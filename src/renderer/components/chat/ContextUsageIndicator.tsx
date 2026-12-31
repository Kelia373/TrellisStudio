import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatedMenuContent } from '@/components/ui/animated-menu-content'
import { MobileSheetContent } from '@/components/ui/mobile-sheet'
import { Popover, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetTrigger } from '@/components/ui/sheet'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import type { SessionUsage } from '@/lib/acp-api'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useOverlayRegistration } from '@/stores/overlay-stack-store'
import { type CompactPhase, type CompactSignals, useCompactRequest } from './compact-request'
import { formatCacheHitRate, resolveFirstCacheHitMetrics } from './context-usage/formatters'
import { TokenBreakdownSection } from './context-usage/TokenBreakdownSection'
import { TurnTelemetrySection } from './context-usage/TurnTelemetrySection'
import type { ContextTokenBreakdown } from './context-usage-estimator'
import {
  contextUsageBreakdown,
  displayedUsagePercent,
  formatReportedCost,
  formatTokenCount,
  isDisplayableSessionUsage,
  isMeaningfulReportedCost,
  nextContextWarning,
  shouldShowSessionUsage
} from './context-usage-utils'
import { RollingText } from './RollingText'
import type { TurnTelemetrySnapshot } from './turn-telemetry'

interface ContextUsageIndicatorProps {
  usage: SessionUsage | null | undefined
  /** Pass session messages so bootstrap-only agent reports stay hidden. */
  messages: ReadonlyArray<{ role: string }>
  /**
   * Effective usage from `resolveEffectiveSessionUsage`: a real agent report
   * when usable, otherwise a local transcript estimate (`estimated: true`).
   * When omitted, falls back to the displayable `usage` report.
   */
  effectiveUsage?: SessionUsage | null
  /** Token segment breakdown for the context details. */
  tokenBreakdown?: ContextTokenBreakdown | null
  /**
   * Lazy breakdown provider, called only while the details popover/sheet is
   * open. Preferred over eagerly computing the breakdown on every stream tick.
   */
  resolveTokenBreakdown?: () => ContextTokenBreakdown | null
  /** Latest turn performance snapshot for the context details. */
  turnTelemetry?: TurnTelemetrySnapshot | null
  className?: string
  /** Sends `/compact`. Pass it only when the agent lists a `compact` command. */
  onCompact?: () => void
  /** Session state the Compact button watches so its pending state never sticks. */
  compactSignals?: Omit<CompactSignals, 'usageUpdatedAt'>
}

const IDLE_SIGNALS: Omit<CompactSignals, 'usageUpdatedAt'> = {
  connected: true,
  activeTurn: false,
  compaction: null
}

/** Ring and bar share one curve so they move together. */
const FILL_TRANSITION =
  'transition-[stroke-dashoffset,transform,color] duration-[400ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none'

/** Card blocks fade up one after another, 40ms apart. */
const STAGGER_ITEM =
  'animate-in fade-in-0 slide-in-from-bottom-1 fill-mode-both duration-200 ease-out motion-reduce:animate-none'

function stagger(index: number): React.CSSProperties {
  return { animationDelay: `${index * 40}ms` }
}

const RING_SIZE = 16
const STROKE = 2
const RADIUS = (RING_SIZE - STROKE) / 2
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

function useContextWarning(percent: number): boolean {
  const warningRef = useRef(false)
  warningRef.current = nextContextWarning(warningRef.current, percent)
  return warningRef.current
}

function hasActiveTokenBreakdown(
  breakdown: ContextTokenBreakdown | null | undefined
): breakdown is ContextTokenBreakdown {
  return Boolean(
    breakdown &&
      breakdown.totalTokens > 0 &&
      breakdown.segments.some((segment) => segment.tokens > 0)
  )
}

/**
 * The context-window details block: capacity bar, honest estimation notice,
 * optional multi-segment token donut breakdown, collapsible turn performance &
 * 3-track timeline, Compact action, reported cost, and tokens-left footer.
 *
 * Shared by the desktop popover and the mobile bottom sheet. The sheet passes
 * `showHeading={false}` because its `SheetTitle` already reads "Context window".
 */
export function ContextUsageDetails({
  usage,
  tokenBreakdown,
  turnTelemetry,
  showHeading = true,
  warning,
  onCompact,
  compactPhase = 'idle',
  compactDisabled = false
}: {
  usage: SessionUsage
  tokenBreakdown?: ContextTokenBreakdown | null
  turnTelemetry?: TurnTelemetrySnapshot | null
  showHeading?: boolean
  warning?: boolean
  onCompact?: () => void
  compactPhase?: CompactPhase
  compactDisabled?: boolean
}): React.JSX.Element {
  const t = useT()
  const percent = displayedUsagePercent(usage)
  const { setupTokens, conversationTokens, setupFraction, conversationFraction, left } =
    contextUsageBreakdown(usage)
  const isWarning = warning ?? nextContextWarning(false, percent)
  const isEstimated = usage.estimated === true
  const showBreakdown = hasActiveTokenBreakdown(tokenBreakdown)
  const pending = compactPhase === 'pending'
  const usedPercentLabel = t(`${Math.round(percent)}% used`)
  const leftRawLabel = `${formatTokenCount(left)} left`
  const footerLeftLabel = t(isWarning ? `Nearing the limit · ${leftRawLabel}` : leftRawLabel)
  const usedDisplay = formatTokenCount(Math.min(Math.max(0, usage.used), usage.size))
  const sizeDisplay = formatTokenCount(usage.size)
  const standaloneCache = !turnTelemetry ? resolveFirstCacheHitMetrics(usage, tokenBreakdown) : null

  return (
    <>
      <div className="space-y-2 tabular-nums">
        {showHeading ? (
          <div
            className={cn('flex items-center justify-between gap-2', STAGGER_ITEM)}
            style={stagger(0)}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <p className="font-medium text-foreground">{t('Context window')}</p>
              {isEstimated && (
                <span
                  data-testid="context-estimated-badge"
                  className="inline-flex shrink-0 items-center rounded-sm bg-foreground/[0.07] px-1.5 py-0.5 text-2xs font-normal leading-none text-muted-foreground"
                >
                  {t('Estimated')}
                </span>
              )}
            </div>
            <RollingText className="shrink-0 text-muted-foreground" text={usedPercentLabel} />
          </div>
        ) : (
          <div
            className={cn('flex items-center justify-between gap-2', STAGGER_ITEM)}
            style={stagger(0)}
          >
            <RollingText className="shrink-0 text-muted-foreground" text={usedPercentLabel} />
            {isEstimated && (
              <span
                data-testid="context-estimated-badge"
                className="inline-flex shrink-0 items-center rounded-sm bg-foreground/[0.07] px-1.5 py-0.5 text-2xs font-normal leading-none text-muted-foreground"
              >
                {t('Estimated')}
              </span>
            )}
          </div>
        )}

        <div
          className={cn(
            'flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-foreground/[0.08]',
            STAGGER_ITEM
          )}
          style={stagger(1)}
          data-testid="context-usage-bar"
          aria-hidden="true"
        >
          <div
            data-segment="setup"
            className="h-full shrink-0 rounded-full bg-foreground/35"
            style={{ width: `${setupFraction * 100}%` }}
          />
          <div className="h-full min-w-0 flex-1">
            <div
              data-segment="conversation"
              className={cn(
                'h-full origin-left rounded-full',
                FILL_TRANSITION,
                isWarning ? 'bg-warning' : 'bg-foreground'
              )}
              style={{
                transform: `scaleX(${
                  setupFraction < 1 ? Math.min(1, conversationFraction / (1 - setupFraction)) : 0
                })`
              }}
            />
          </div>
        </div>

        {isEstimated && (
          <p
            data-testid="context-estimated-note"
            className={cn('text-xs leading-4 text-muted-foreground', STAGGER_ITEM)}
            style={stagger(1)}
          >
            {t('This agent did not report exact usage; shown values are locally estimated.')}
          </p>
        )}

        {!showBreakdown && (
          <dl className={cn('space-y-1 text-muted-foreground', STAGGER_ITEM)} style={stagger(2)}>
            <div className="flex items-center justify-between gap-2">
              <dt className="flex items-center gap-1.5">
                <span className="size-1.5 rounded-full bg-foreground/35" aria-hidden="true" />
                {t('Setup')}
              </dt>
              <dd>{formatTokenCount(setupTokens)}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="flex items-center gap-1.5">
                <span
                  className={cn(
                    'size-1.5 rounded-full',
                    isWarning ? 'bg-warning' : 'bg-foreground'
                  )}
                  aria-hidden="true"
                />
                {t('Conversation')}
              </dt>
              <dd>{formatTokenCount(conversationTokens)}</dd>
            </div>
          </dl>
        )}
      </div>

      {showBreakdown && (
        <TokenBreakdownSection
          breakdown={tokenBreakdown}
          className={STAGGER_ITEM}
          style={stagger(2)}
        />
      )}

      {turnTelemetry && (
        <TurnTelemetrySection
          telemetry={turnTelemetry}
          fallbackCacheSource={usage}
          className={STAGGER_ITEM}
          style={stagger(3)}
        />
      )}

      {standaloneCache && standaloneCache.ratePercent !== null && (
        <div
          data-testid="context-cache-hit"
          className={cn(
            'flex items-baseline justify-between gap-2 border-t-[0.5px] border-border/70 pt-2.5 text-xs',
            STAGGER_ITEM
          )}
          style={stagger(3)}
        >
          <p className="text-muted-foreground">{t('Cache hit rate')}</p>
          <p className="font-medium tabular-nums text-foreground">
            {formatCacheHitRate(standaloneCache.ratePercent)}
          </p>
        </div>
      )}

      {onCompact && (
        <button
          type="button"
          onClick={onCompact}
          style={stagger(4)}
          disabled={pending || compactDisabled}
          aria-busy={pending || undefined}
          className={cn(
            'inline-flex h-8 pointer-coarse:min-h-11 w-full items-center justify-center rounded-lg bg-control-fill text-xs font-medium text-foreground shadow-control',
            'transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
            'hover:bg-control-fill-hover active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring',
            'disabled:cursor-not-allowed disabled:opacity-60 disabled:active:scale-100 motion-reduce:transition-none',
            STAGGER_ITEM
          )}
        >
          {t(pending ? 'Compacting…' : 'Compact')}
        </button>
      )}

      {isMeaningfulReportedCost(usage.cost) && usage.cost && (
        <div
          className={cn(
            'flex items-baseline justify-between gap-2 border-t-[0.5px] border-border/70 pt-2.5 text-xs',
            STAGGER_ITEM
          )}
          style={stagger(5)}
        >
          <p className="text-muted-foreground">{t('Reported cost')}</p>
          <p className="font-medium tabular-nums text-foreground">
            {formatReportedCost(usage.cost.amount, usage.cost.currency)}
          </p>
        </div>
      )}

      <div
        className={cn(
          'flex flex-col border-t-[0.5px] border-border/70 pt-2.5 text-2xs text-muted-foreground',
          STAGGER_ITEM
        )}
        style={stagger(6)}
      >
        <div className="flex items-baseline justify-between gap-2 tabular-nums">
          <p className={cn(isWarning && 'text-warning')} data-testid="context-left">
            <RollingText text={footerLeftLabel} />
          </p>
          <span className="shrink-0 text-muted-foreground">
            {isEstimated ? `≈${usedDisplay}` : usedDisplay} / {sizeDisplay}
          </span>
        </div>
        {/* Always mounted, so screen readers announce the failure when it appears.
            Empty, it has no height; the gap lives on the message so the card does not jump. */}
        <p role="status">
          {compactPhase === 'failed' && (
            <span className="mt-0.5 block animate-in fade-in-0 duration-150 text-destructive motion-reduce:animate-none">
              {t("Compact didn't finish")}
            </span>
          )}
        </p>
      </div>
    </>
  )
}

/**
 * Conversation-adjusted context ring from ACP `usage_update` (or local estimate
 * when an agent does not report exact usage).
 *
 * Desktop opens the details in a V2 overlay popover. The mobile web shell opens
 * the same details in a bottom sheet so it never clips or collides with the OSK.
 */
export function ContextUsageIndicator({
  usage,
  messages,
  effectiveUsage,
  tokenBreakdown,
  resolveTokenBreakdown,
  turnTelemetry,
  className,
  onCompact,
  compactSignals = IDLE_SIGNALS
}: ContextUsageIndicatorProps): React.JSX.Element | null {
  // Every hook runs before the early return below so the hook order never
  // depends on whether the ring is currently visible.
  const t = useT()
  const isMobile = useMobileWebShell()
  const [sheetOpen, setSheetOpen] = useState(false)
  const [cardOpen, setCardOpen] = useState(false)
  const closeSheet = useCallback(() => setSheetOpen(false), [])
  // `effectiveUsage` is computed by the composer (reported report or local
  // estimate); legacy callers that omit it keep the reported-only gate.
  const visible =
    effectiveUsage !== undefined
      ? isDisplayableSessionUsage(effectiveUsage)
        ? effectiveUsage
        : null
      : shouldShowSessionUsage(usage, messages)
  const ringRendered = Boolean(visible && isDisplayableSessionUsage(visible))
  // The sheet only exists on the mobile shell, so only a mobile sheet registers.
  useOverlayRegistration('context-details-sheet', isMobile && sheetOpen && ringRendered, closeSheet)
  // A hidden ring, or a shell flip to desktop (the `Sheet` unmounts), must not
  // leave the sheet armed: Back would consume a phantom overlay and flipping
  // back would pop the sheet open again.
  useEffect(() => {
    if (!ringRendered || !isMobile) setSheetOpen(false)
  }, [ringRendered, isMobile])
  const compact = useCompactRequest(
    { ...compactSignals, usageUpdatedAt: usage?.updatedAt ?? effectiveUsage?.updatedAt ?? null },
    onCompact
  )
  const warning = useContextWarning(
    visible && isDisplayableSessionUsage(visible) ? displayedUsagePercent(visible) : 0
  )

  if (!visible || !isDisplayableSessionUsage(visible)) return null

  const percent = displayedUsagePercent(visible)
  const offset = CIRCUMFERENCE * (1 - percent / 100)
  const detailsOpen = cardOpen || sheetOpen
  const hasLazyBreakdown = tokenBreakdown === undefined && resolveTokenBreakdown !== undefined
  const breakdown =
    tokenBreakdown !== undefined
      ? tokenBreakdown
      : detailsOpen && resolveTokenBreakdown
        ? resolveTokenBreakdown()
        : null
  const richContent =
    hasActiveTokenBreakdown(breakdown) ||
    Boolean(turnTelemetry) ||
    (hasLazyBreakdown && !detailsOpen)

  const details = (showHeading: boolean) => (
    <ContextUsageDetails
      usage={visible}
      tokenBreakdown={breakdown}
      turnTelemetry={turnTelemetry}
      showHeading={showHeading}
      warning={warning}
      onCompact={onCompact ? compact.request : undefined}
      compactPhase={compact.phase}
      compactDisabled={compactSignals.activeTurn || !compactSignals.connected}
    />
  )

  const ring = (
    <button
      type="button"
      aria-label={t(
        `Context ${Math.round(percent)}%, ${formatTokenCount(
          Math.min(visible.used, visible.size)
        )} of ${formatTokenCount(visible.size)} tokens${warning ? ', nearing the limit' : ''}`
      )}
      data-warning={warning || undefined}
      data-estimated={visible.estimated || undefined}
      className={cn(
        'relative inline-flex size-8 shrink-0 items-center justify-center transition-[color,transform] ease-out motion-reduce:transition-none',
        warning ? 'text-warning' : 'text-muted-foreground hover:text-foreground',
        // 32px ring, 44px hit area on every side; a mouse on a wide pane keeps
        // the tighter desktop pad.
        "after:absolute after:-inset-1.5 after:content-[''] @[400px]:pointer-fine:after:inset-x-0 @[400px]:pointer-fine:after:-inset-y-1",
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        className
      )}
    >
      <svg
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
        className="shrink-0 -rotate-90"
        role="presentation"
        focusable="false"
      >
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.22}
          strokeWidth={STROKE}
        />
        <circle
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={STROKE}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={offset}
          className={FILL_TRANSITION}
        />
      </svg>
    </button>
  )

  if (isMobile) {
    return (
      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetTrigger asChild>{ring}</SheetTrigger>
        <MobileSheetContent
          title={t('Context window')}
          aria-describedby={undefined}
          bodyClassName="gap-3 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1 text-sm"
        >
          {details(false)}
        </MobileSheetContent>
      </Sheet>
    )
  }

  return (
    <Popover open={cardOpen} onOpenChange={setCardOpen}>
      <PopoverTrigger asChild>{ring}</PopoverTrigger>
      {/* Transition, not keyframes: a close stopped halfway reverses smoothly. */}
      <AnimatedMenuContent
        open={cardOpen}
        surface="panel"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className={cn(
          'max-h-[min(78dvh,560px)] max-w-[calc(100vw-1.5rem)] space-y-3 overflow-y-auto sidebar-scroll p-3.5 text-xs',
          richContent ? 'w-[344px]' : 'w-60'
        )}
      >
        {details(true)}
      </AnimatedMenuContent>
    </Popover>
  )
}
