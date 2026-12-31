import type { SubagentAgent } from '@shared/types/subagent'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Check, Copy, ShieldAlert, ShieldCheck } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import type { PermissionOption } from '@/lib/acp-api'
import { copyText } from '@/lib/copy-text'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { cn } from '@/lib/utils'
import {
  type PendingPermission,
  useAcpStore,
  useAgentIcon,
  useAgentTemplateId
} from '@/stores/acp-store'
import { AgentGlyph } from './AgentGlyph'
import {
  analyzePermission,
  operationTitleKey,
  type PermissionRiskLabel,
  riskLabelKey
} from './permission-prompt-analysis'
import { askingOrchestratedSubagent } from './subagent-strip'
import {
  isAllowOption,
  isRejectOption,
  pickPrimaryAllowOption,
  pickRejectOption
} from './tool-call-format'

/**
 * Mobile only: taps this soon after a request first renders are ignored, so a
 * tap aimed at the editor (or a scroll) cannot land on Allow as the prompt
 * appears under the thumb.
 */
const APPROVAL_ACTIVATION_GUARD_MS = 400

const RISK_BADGE_CLASS: Record<PermissionRiskLabel, string> = {
  'read-only': 'border-success/30 bg-success/10 text-success',
  write: 'border-warning/35 bg-warning/10 text-warning',
  compound: 'border-warning/40 bg-warning/15 text-warning',
  'high-risk': 'border-destructive/40 bg-destructive/10 text-destructive'
}

interface PermissionPromptProps {
  permission: PendingPermission
  /** Render flush with the composer surface instead of as a standalone panel. */
  embedded?: boolean
  /**
   * False while the pane is hidden (a background tab). The 400ms tap guard
   * starts when the prompt is on screen, so it restarts when this turns true.
   */
  isVisible?: boolean
}

/**
 * The approval's asking child: its own glyph and title, when the pending
 * permission belongs to an orchestrated run of this chat. The join is
 * renderer-side — the request's `agentId` is the child host agent's.
 */
function AskingChild({ agent, title }: { agent: SubagentAgent; title: string }): React.JSX.Element {
  const templateId = useAgentTemplateId(agent.agentId, agent.configId)
  const icon = useAgentIcon(agent.agentId, agent.configId)
  return (
    <span className="inline-flex min-w-0 items-center gap-1 font-normal text-muted-foreground">
      <AgentGlyph templateId={templateId} icon={icon} size={14} />
      <span className="truncate">{title}</span>
    </span>
  )
}

/**
 * Inline approval prompt for a single pending request. It intentionally has
 * no dismiss or outside-click behavior; the agent stays paused until the user
 * chooses an option or explicitly cancels the request.
 */
export function PermissionPrompt({
  permission,
  embedded = true,
  isVisible = true
}: PermissionPromptProps): React.JSX.Element {
  const t = useT()
  const respond = useAcpStore((s) => s.respondPermission)
  const isMobileShell = useMobileWebShell()
  const asking = useAcpStore((s) =>
    askingOrchestratedSubagent(s.toolCalls?.[permission.sessionId], permission.agentId)
  )

  const analysis = useMemo(() => analyzePermission(permission.toolCall), [permission.toolCall])
  const options = permission.options ?? []
  const optionsKey = useMemo(() => {
    try {
      return JSON.stringify(options)
    } catch {
      return options.map((o) => `${o.optionId}:${o.kind ?? ''}`).join('|')
    }
  }, [options])

  // Inline second confirmation for "always allow": the armed key is bound to
  // (requestId, optionId, request content, options). A new ticket or changed
  // payload never inherits an armed confirmation.
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const sentRef = useRef<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const confirmKeyFor = useCallback(
    (optionId: string) =>
      `${permission.requestId}|${optionId}|${analysis.fingerprint}|${optionsKey}`,
    [permission.requestId, analysis.fingerprint, optionsKey]
  )

  // When this request first became visible: set at mount and again whenever
  // the requestId changes (the prompt is not re-keyed per request) or a hidden
  // pane turns visible. A request that changes while hidden is stamped when
  // the pane shows. Monotonic clock: a wall-clock step backwards must not
  // keep the guard closed.
  const shownRef = useRef({
    requestId: permission.requestId,
    at: performance.now()
  })
  useLayoutEffect(() => {
    if (!isVisible) return
    shownRef.current = {
      requestId: permission.requestId,
      at: performance.now()
    }
  }, [permission.requestId, isVisible])

  // Reset all per-request UI state when the ticket or its payload/options change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset is keyed on these identities
  useEffect(() => {
    setPendingConfirm(null)
    setExpanded(false)
    setCopied(false)
    sentRef.current = null
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [permission.requestId, analysis.fingerprint, optionsKey])

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    []
  )

  const guardBlocked = useCallback((): boolean => {
    if (isMobileShell && performance.now() - shownRef.current.at < APPROVAL_ACTIVATION_GUARD_MS) {
      void logFrontendError({
        level: 'info',
        source: 'PermissionPrompt.activationGuard',
        message: `Ignored early tap on permission request ${permission.requestId}`
      })
      return true
    }
    return false
  }, [isMobileShell, permission.requestId])

  const sendOption = useCallback(
    (optionId?: string) => {
      const sendKey = `${permission.requestId}|${optionId ?? 'cancel'}|${analysis.fingerprint}`
      if (sentRef.current === sendKey) return
      sentRef.current = sendKey
      void respond(permission.requestId, optionId).catch(() => {
        if (sentRef.current === sendKey) sentRef.current = null
        toast.error(t('Could not send the permission response. Try again.'))
      })
    },
    [respond, permission.requestId, analysis.fingerprint, t]
  )

  const { allows, others, rejects, primaryAllowId } = useMemo(() => {
    const allowOpts = options.filter(isAllowOption)
    const rejectOpts = options.filter(isRejectOption)
    const otherOpts = options.filter((o) => !isAllowOption(o) && !isRejectOption(o))
    const primary = pickPrimaryAllowOption(allowOpts)
    return {
      allows: allowOpts,
      others: otherOpts,
      rejects: rejectOpts,
      primaryAllowId: primary?.optionId ?? null
    }
  }, [options])

  const hasAllowAlways = allows.some((o) => o.kind === 'allow_always')
  const confirmingOption = allows.find(
    (o) => o.kind === 'allow_always' && pendingConfirm === confirmKeyFor(o.optionId)
  )
  const confirming = confirmingOption !== undefined

  const optionLabel = (option: PermissionOption): string => {
    switch (option.kind) {
      case 'allow_once':
        return t('Allow once')
      case 'allow_always':
        return t('Always allow')
      case 'reject_once':
        return t('Reject')
      case 'reject_always':
        return t('Always reject')
      default:
        return t(option.name)
    }
  }

  const handleOptionClick = (option: PermissionOption): void => {
    if (guardBlocked()) return
    if (option.kind === 'allow_always') {
      const key = confirmKeyFor(option.optionId)
      if (pendingConfirm === key) {
        setPendingConfirm(null)
        sendOption(option.optionId)
        return
      }
      // The protocol provides no structured scope/lifetime field for broader
      // grants, so an allow_always click always arms an inline confirmation
      // (and expands the full command) before anything is sent.
      setPendingConfirm(key)
      setExpanded(true)
      return
    }
    setPendingConfirm(null)
    sendOption(option.optionId)
  }

  const handleCancel = (): void => {
    if (guardBlocked()) return
    setPendingConfirm(null)
    sendOption(undefined)
  }

  const handleCopy = (): void => {
    if (analysis.rawCommand === null) return
    const raw = analysis.rawCommand
    void copyText(raw).then((ok) => {
      if (!ok) {
        toast.error(t('Failed to copy'))
        return
      }
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1500)
    })
  }

  const renderOption = (option: PermissionOption): React.JSX.Element => {
    const allow = isAllowOption(option)
    const reject = isRejectOption(option)
    const allowAlways = option.kind === 'allow_always'
    const primary = allow && option.kind === 'allow_once' && option.optionId === primaryAllowId
    const armed = allowAlways && pendingConfirm === confirmKeyFor(option.optionId)
    const label = armed ? t('Confirm always allow?') : optionLabel(option)

    return (
      <Button
        key={option.optionId}
        variant={primary ? 'default' : 'outline'}
        size={isMobileShell ? 'touch' : 'sm'}
        className={cn(
          'min-w-0 rounded-lg px-3 font-medium whitespace-nowrap transition-[scale,color,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.97] motion-reduce:active:scale-100',
          !isMobileShell && 'h-8 text-xs',
          primary && 'shadow-2xs',
          !primary &&
            !reject &&
            'border-border/70 bg-secondary/30 text-foreground hover:bg-secondary/70 hover:text-foreground',
          reject &&
            'border-transparent text-muted-foreground hover:border-destructive/25 hover:bg-destructive/10 hover:text-destructive',
          armed &&
            'border-warning/60 bg-warning/15 text-warning hover:border-warning/70 hover:bg-warning/20 hover:text-warning'
        )}
        onClick={() => handleOptionClick(option)}
        title={option.name}
        data-armed={armed ? 'true' : undefined}
      >
        {allow ? (
          <ShieldCheck size={14} className="shrink-0" aria-hidden="true" />
        ) : reject ? (
          <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
        ) : null}
        <span className="truncate">{label}</span>
      </Button>
    )
  }

  const rejectOnCancel = pickRejectOption(options)
  const collapsible = analysis.isPlain && analysis.lineCount > 3 && analysis.displayCommand !== null
  const showFullCommand = !collapsible || expanded || confirming
  const shownCommand =
    analysis.displayCommand === null
      ? null
      : showFullCommand
        ? analysis.displayCommand
        : analysis.lines.slice(0, 3).join('\n')
  const expandLabel = t('Expand all (total {n} lines)').replace('{n}', String(analysis.lineCount))

  return (
    <section
      aria-labelledby={`permission-title-${permission.requestId}`}
      // Mobile: drops its own live region; the shell live region that will
      // announce approvals ships with the a11y-floor goal. Until it lands, a new
      // request is not announced on mobile (this section never takes focus).
      aria-live={isMobileShell ? undefined : 'polite'}
      data-approval-prompt={`permission:${permission.requestId}`}
      className={cn(
        'px-3.5 py-3 sm:px-4',
        embedded
          ? 'rounded-t-[15px] border-b border-warning/20 bg-warning/[0.035]'
          : 'rounded-2xl border border-warning/25 bg-card shadow-sm'
      )}
      data-testid="permission-prompt"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border border-warning/30 bg-warning/15 text-warning">
          <ShieldAlert size={13} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <h2
            id={`permission-title-${permission.requestId}`}
            className="flex items-center gap-1.5 text-xs font-semibold leading-5 text-foreground"
          >
            {t(operationTitleKey(analysis.effectiveKind))}
            {asking?.agent && (
              <>
                <span aria-hidden="true" className="font-normal text-muted-foreground">
                  ·
                </span>
                <AskingChild agent={asking.agent} title={asking.title} />
              </>
            )}
          </h2>

          {analysis.displayDescription ? (
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground break-words [overflow-wrap:anywhere] whitespace-pre-wrap">
              {analysis.displayDescription}
            </p>
          ) : analysis.fallbackSummary ? (
            <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1 text-xs leading-relaxed text-muted-foreground">
              {analysis.fallbackSummary.labelKey && (
                <span>{t(analysis.fallbackSummary.labelKey)}</span>
              )}
              <code className="min-w-0 rounded border border-border/50 bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-foreground break-words [overflow-wrap:anywhere] select-all">
                {analysis.fallbackSummary.displayValue}
              </code>
            </p>
          ) : null}

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {analysis.riskLabels.map((label) => (
              <span
                key={label}
                data-risk-badge={label}
                className={cn(
                  'inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-medium leading-tight',
                  RISK_BADGE_CLASS[label]
                )}
              >
                {t(riskLabelKey(label))}
              </span>
            ))}
            {asking?.workspace?.mode === 'worktree' && (
              <span
                data-testid="permission-worktree-note"
                className="inline-flex items-center rounded-md border border-border/60 bg-secondary/40 px-1.5 py-0.5 text-xs font-normal leading-tight text-muted-foreground"
              >
                {t('Separate worktree')}
              </span>
            )}
          </div>
        </div>
      </div>

      {analysis.rawCommand !== null && shownCommand !== null ? (
        <div
          data-testid="permission-raw-command"
          className="mt-2.5 rounded-lg border border-border/60 bg-muted/35"
        >
          <div className="px-2.5 pt-2">
            <div className="text-xs font-medium text-muted-foreground">{t('Original command')}</div>
            <pre className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-xs leading-relaxed text-foreground select-text">
              <code
                data-testid="permission-command-text"
                className="block break-words [overflow-wrap:anywhere]"
              >
                {shownCommand}
              </code>
            </pre>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2 pt-1.5">
            {collapsible ? (
              <Button
                type="button"
                variant="ghost"
                size={isMobileShell ? 'touch' : 'sm'}
                className={cn(
                  'rounded-lg px-2 text-muted-foreground transition-colors duration-150 hover:bg-secondary hover:text-foreground',
                  !isMobileShell && 'h-8 text-xs'
                )}
                aria-expanded={showFullCommand}
                onClick={() => setExpanded((v) => !v)}
              >
                {showFullCommand ? t('Collapse') : expandLabel}
              </Button>
            ) : (
              <span />
            )}
            <Button
              type="button"
              variant="outline"
              size={isMobileShell ? 'touch' : 'sm'}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium active:scale-[0.97] motion-reduce:active:scale-100',
                !isMobileShell && 'h-8'
              )}
              title={
                analysis.hiddenChars.length > 0
                  ? t('Copy keeps the original hidden characters.')
                  : t('Copy original command')
              }
              onClick={handleCopy}
            >
              {copied ? (
                <Check size={14} className="shrink-0 text-success" aria-hidden="true" />
              ) : (
                <Copy size={14} className="shrink-0" aria-hidden="true" />
              )}
              <span>{t('Copy original command')}</span>
            </Button>
          </div>
        </div>
      ) : analysis.commandMissing ? (
        <p
          data-testid="permission-command-missing"
          className="mt-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-2 text-xs leading-relaxed text-destructive"
        >
          {t(
            'The complete command was not provided or cannot be reliably read. Treat it as high risk.'
          )}
        </p>
      ) : null}

      {analysis.hiddenChars.length > 0 && (
        <p
          data-testid="permission-hidden-warning"
          className="mt-2 text-xs leading-relaxed text-warning"
        >
          {t('Hidden or control characters are shown as visible markers.')}
          {analysis.rawCommand !== null && <> {t('Copy keeps the original hidden characters.')}</>}
        </p>
      )}

      {analysis.rawCommand !== null && (analysis.highRisk || analysis.compound) && (
        <p
          data-testid="permission-risk-notice"
          className="mt-2 text-xs leading-relaxed text-warning"
        >
          {t('This is a high-risk or compound command. Review the full payload before allowing.')}
        </p>
      )}

      {options.length === 0 && (
        <p className="ml-8 mt-2 text-xs leading-relaxed text-muted-foreground">
          {t('The agent provided no choices. Cancel the request to keep this action blocked.')}
        </p>
      )}

      <fieldset
        className={cn('mt-2.5 flex flex-wrap items-center', isMobileShell ? 'gap-3' : 'gap-2')}
      >
        <legend className="sr-only">{t('Permission options')}</legend>
        {allows.map(renderOption)}
        {others.map(renderOption)}
        {rejects.length > 0 ? (
          rejects.map(renderOption)
        ) : (
          <Button
            variant="ghost"
            size={isMobileShell ? 'touch' : 'sm'}
            className={cn(
              'rounded-lg px-2.5 text-muted-foreground transition-colors duration-150 hover:bg-destructive/10 hover:text-destructive',
              !isMobileShell && 'h-8 text-xs'
            )}
            onClick={handleCancel}
          >
            <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
            <span>{t('Cancel request')}</span>
          </Button>
        )}
      </fieldset>

      {confirming && (
        <p
          role="status"
          data-testid="permission-confirm-hint"
          className="mt-2 text-xs leading-relaxed text-warning"
        >
          {t('Click again to send. This confirmation resets if the request changes.')}
        </p>
      )}

      {hasAllowAlways && (
        <p
          data-testid="permission-scope-unknown"
          className="mt-2 text-xs leading-relaxed text-muted-foreground"
        >
          {t('The scope and lifetime of this approval are not provided.')}
        </p>
      )}

      {rejectOnCancel && (
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          {t('Choose an option to continue.')}
        </p>
      )}
    </section>
  )
}
