/**
 * The single in-session routing entry: the composer's bottom-right model pill.
 *
 * Collapsed: AgentGlyph + actual effective model + thinking level; a subtle
 * status dot when the session is bound to a custom pool (normal green, amber
 * auto-switch with animate-mark-pop, hollow ring for temporary out-of-pool,
 * red for POOL_EXHAUSTED).
 * Expanded:
 * - custom pool: 3-section compact panel (320px desktop Popover / mobile Sheet)
 *   with header, priority slot list (PICKER_ROW_SELECTED, no checkmark, one-click
 *   global pause/resume with undo toast), and footer (thinking tuning + smooth
 *   CSS Grid collapsible out-of-pool escape valve);
 * - POOL_EXHAUSTED: top diagnostic block with dual escape buttons;
 * - auto route: all available accounts/models with search & hot-switch.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AgentGlyph } from '@/components/chat/AgentGlyph'
import { ComposerPill } from '@/components/chat/ComposerPill'
import { flattenConfigOptionValues } from '@/components/chat/chat-input-bar-config'
import {
  AlertTriangle,
  ChevronDown,
  Pause,
  Search,
  Settings,
  ShieldAlert
} from '@/components/icons'
import { usePoolAccountChoices } from '@/components/settings/model-pools/pool-choices'
import {
  formatCountdown,
  summarizePoolHealth,
  useCooldownTicker
} from '@/components/settings/model-pools/pool-ui-helpers'
import { AnimatedMenuContent } from '@/components/ui/animated-menu-content'
import { Button } from '@/components/ui/button'
import {
  FOCUS_RING_CLASS,
  PANEL_FIELD_CLASS,
  PANEL_FIELD_ICON_CLASS,
  PANEL_ICON_BUTTON_CLASS
} from '@/components/ui/panel-styles'
import { Popover, PopoverAnchor, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import { useMobileWebShell } from '@/hooks/use-mobile-web-shell'
import type { ModelPoolSlot } from '@/lib/model-pools-api'
import {
  annotatePoolSlots,
  effectivePoolId,
  isAutoPoolId,
  isKnownCustomPool,
  routeDisplayName,
  slotToPendingBinding
} from '@/lib/routing-model'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { poolById, useModelPoolsStore } from '@/stores/model-pools-store'
import {
  clearPoolCooldownsAndRetry,
  hotSwitchSession,
  leavePoolTemporarily,
  syncSessionBindingFromLive,
  togglePoolAccountPaused
} from '@/stores/pool-routing-actions'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { PICKER_ROW_SELECTED } from '../selector-tokens'
import { OPEN_OUTSIDE_MODELS_EVENT } from './PoolConfirmBar'

export interface PoolComposerSelectorProps {
  sessionId: string
  disabled?: boolean
  busy?: boolean
  compact?: boolean
}

function modelDisplayName(
  session: ReturnType<typeof useAcpStore.getState>['sessions'][string] | undefined,
  fallbackModelId: string | null | undefined
): string {
  if (!session) return fallbackModelId ?? '模型'
  const modelOption = session.configOptions.find((option) => option.category === 'model')
  const modelValue =
    session.models?.currentModelId ??
    (typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : null)
  const match = modelOption
    ? flattenConfigOptionValues(modelOption).find((item) => item.value === modelValue)
    : null
  if (match?.name) return match.name
  if (modelValue) {
    const available = session.models?.availableModels.find((m) => m.modelId === modelValue)
    return available?.name || fallbackModelId || modelValue
  }
  return fallbackModelId ?? '模型'
}

function thinkingInfo(
  session: ReturnType<typeof useAcpStore.getState>['sessions'][string] | undefined
): {
  optionId: string | null
  current: string | null
  options: { value: string; name: string }[]
} {
  const option = session?.configOptions.find(
    (item) => item.category === 'thought_level' || item.id === 'thought_level'
  )
  if (!option) return { optionId: null, current: null, options: [] }
  return {
    optionId: option.id,
    current: typeof option.currentValue === 'string' ? option.currentValue : null,
    options: flattenConfigOptionValues(option).map((item) => ({
      value: String(item.value),
      name: item.name || String(item.value)
    }))
  }
}

export function PoolComposerSelector({
  sessionId,
  disabled = false,
  busy = false,
  compact = false
}: PoolComposerSelectorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [outsideExpanded, setOutsideExpanded] = useState(false)
  const [outsideQuery, setOutsideQuery] = useState('')
  const [switching, setSwitching] = useState<string | null>(null)
  const outsideSearchRef = useRef<HTMLInputElement>(null)
  const isMobile = useMobileWebShell()

  const binding = useSessionBindingsStore((state) => state.bindings[sessionId])
  const autoSwitchedAt = useSessionBindingsStore((state) => state.autoSwitchedAt[sessionId] ?? null)
  const exhaustedNotice = useSessionBindingsStore((state) => state.exhausted[sessionId] ?? null)
  const clearAutoSwitched = useSessionBindingsStore((state) => state.clearAutoSwitched)
  const loadBinding = useSessionBindingsStore((state) => state.loadBinding)

  const pools = useModelPoolsStore((state) => state.pools)
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const session = useAcpStore((state) => state.sessions[sessionId])
  const agentConfigs = useAcpStore((state) => state.agentConfigs ?? [])
  const botPoolId = useBotWorkspaceStore((state) =>
    session?.botSlug
      ? state.bots.find((item) => item.slug === session.botSlug)?.engineBinding.poolId
      : undefined
  )
  const choices = usePoolAccountChoices()
  const accountAvailability = useAccountAvailability().snapshot

  useEffect(() => {
    if (!binding) void loadBinding(sessionId)
  }, [binding, loadBinding, sessionId])

  useEffect(() => {
    const onOpenOutside = (event: Event): void => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId !== sessionId) return
      setOutsideExpanded(true)
      setOpen(true)
      window.setTimeout(() => outsideSearchRef.current?.focus(), 60)
    }
    window.addEventListener(OPEN_OUTSIDE_MODELS_EVENT, onOpenOutside)
    return () => window.removeEventListener(OPEN_OUTSIDE_MODELS_EVENT, onOpenOutside)
  }, [sessionId])

  const sessionPoolId = effectivePoolId(binding?.poolId)
  const botEffectivePoolId = effectivePoolId(botPoolId)
  const hasSessionCustomPool =
    !isAutoPoolId(sessionPoolId) && isKnownCustomPool(sessionPoolId, pools)
  const hasBotCustomPool =
    !isAutoPoolId(botEffectivePoolId) && isKnownCustomPool(botEffectivePoolId, pools)

  // If the bot is bound to a custom pool but this session temporarily left it,
  // keep showing the custom pool panel with the hollow-ring outside indicator.
  const activePoolId = hasSessionCustomPool
    ? sessionPoolId
    : hasBotCustomPool
      ? botEffectivePoolId
      : sessionPoolId
  const customPoolSelected = !isAutoPoolId(activePoolId) && isKnownCustomPool(activePoolId, pools)
  const usingOutsideModel = customPoolSelected && isAutoPoolId(sessionPoolId)
  const pool = poolById(pools, activePoolId)

  const hasCooling = useMemo(
    () => Object.values(cooldowns).some((row) => row.status === 'cooldown'),
    [cooldowns]
  )
  const nowMs = useCooldownTicker(open && customPoolSelected && hasCooling)

  const slots = useMemo(
    () =>
      customPoolSelected ? annotatePoolSlots(pool, cooldowns, nowMs, accountAvailability) : [],
    [cooldowns, customPoolSelected, pool, nowMs, accountAvailability]
  )
  const summary = useMemo(() => summarizePoolHealth(slots), [slots])
  const isExhausted = customPoolSelected && (summary.exhausted || exhaustedNotice !== null)

  const thinking = thinkingInfo(session)
  const modelName = modelDisplayName(session, binding?.modelId)
  const thinkingName =
    thinking.options.find((option) => option.value === thinking.current)?.name ?? null
  const routeName = routeDisplayName(activePoolId, pools)
  const autoSwitched = autoSwitchedAt !== null

  const activeAgentConfig = agentConfigs.find((cfg) => cfg.id === binding?.agentId)
  const activeSlotIndex = slots.findIndex(
    (item) => binding?.accountId === item.slot.accountId && binding?.modelId === item.slot.modelId
  )

  const handleOpenChange = (next: boolean): void => {
    setOpen(next)
    if (next && autoSwitched) {
      clearAutoSwitched(sessionId)
    }
  }

  const runSwitch = async (key: string, action: () => Promise<{ ok: boolean }>): Promise<void> => {
    if (switching) return
    setSwitching(key)
    try {
      const result = await action()
      if (result.ok) setOpen(false)
    } finally {
      setSwitching(null)
    }
  }

  const switchToSlot = (slot: ModelPoolSlot): void => {
    void runSwitch(`slot:${slot.id}`, () =>
      hotSwitchSession(sessionId, slotToPendingBinding(slot, activePoolId), {
        autoSwitched: true
      })
    )
  }

  const switchToAccountModel = (
    accountKey: string,
    agentId: string,
    modelId: string,
    targetThinking: string | null
  ): void => {
    void runSwitch(`model:${accountKey}:${modelId}`, () =>
      leavePoolTemporarily(sessionId, {
        accountId: accountKey,
        agentId,
        modelId,
        ...(targetThinking ? { thinkingLevel: targetThinking } : {})
      })
    )
  }

  const handleToggleSlotGlobal = async (
    accountKey: string,
    accountLabel: string,
    pause: boolean
  ): Promise<void> => {
    if (switching) return
    setSwitching(`toggle:${accountKey}`)
    try {
      const ok = await togglePoolAccountPaused(accountKey, pause)
      // The store surfaces the real error toast; never claim success when the
      // host refused the pause/resume.
      if (ok === false) return
      toast.info(pause ? `已全局暂停「${accountLabel}」` : `已全局恢复「${accountLabel}」`, {
        duration: 4000,
        action: {
          label: '撤销',
          onClick: () => {
            void togglePoolAccountPaused(accountKey, !pause)
          }
        }
      })
    } finally {
      setSwitching(null)
    }
  }

  const handleClearCooldownsAndRetry = async (): Promise<void> => {
    if (switching) return
    setSwitching('exhausted-retry')
    try {
      const ok = await clearPoolCooldownsAndRetry(sessionId)
      if (ok) setOpen(false)
    } finally {
      setSwitching(null)
    }
  }

  const pickThinking = async (value: string): Promise<void> => {
    if (!thinking.optionId) return
    await useAcpStore.getState().setConfigOption(sessionId, thinking.optionId, value)
    await syncSessionBindingFromLive(sessionId)
  }

  const filteredChoices = useMemo(() => {
    const q = outsideQuery.trim().toLowerCase()
    if (!q) return choices
    return choices
      .map((choice) => ({
        ...choice,
        models: choice.models.filter(
          (model) =>
            model.label.toLowerCase().includes(q) ||
            model.id.toLowerCase().includes(q) ||
            choice.label.toLowerCase().includes(q)
        )
      }))
      .filter((choice) => choice.models.length > 0)
  }, [choices, outsideQuery])

  const renderAccountModelList = (targetPool: 'auto' | 'outside'): React.JSX.Element => (
    <div className="flex flex-col gap-2" data-testid={`pool-models-${targetPool}`}>
      <div className="relative px-1">
        <Search size={13} className={PANEL_FIELD_ICON_CLASS} aria-hidden="true" />
        <input
          ref={targetPool === 'outside' ? outsideSearchRef : undefined}
          type="text"
          value={outsideQuery}
          onChange={(event) => setOutsideQuery(event.target.value)}
          placeholder="搜索账户或模型…"
          aria-label="搜索账户或模型"
          className={cn(PANEL_FIELD_CLASS, 'h-7 w-full pl-7 pr-2')}
        />
      </div>
      <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto px-0.5">
        {filteredChoices.length === 0 ? (
          <p className="px-2 py-3 text-center text-2xs text-muted-foreground">没有匹配的模型</p>
        ) : (
          filteredChoices.map((choice) => (
            <div key={choice.key} className="flex flex-col gap-0.5">
              <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">
                {choice.label}
              </div>
              {choice.models.length === 0 ? (
                <span className="px-2 py-1 text-2xs text-muted-foreground">暂无可用模型</span>
              ) : (
                choice.models.map((model) => {
                  const selected =
                    binding?.modelId === model.id && binding?.agentId === choice.agentId
                  const cfg = agentConfigs.find((item) => item.id === choice.agentId)
                  return (
                    <button
                      key={`${choice.key}:${model.id}`}
                      type="button"
                      disabled={disabled || busy || switching !== null}
                      data-testid={`pool-model-${targetPool}-${choice.key}-${model.id}`}
                      aria-pressed={selected}
                      onClick={() =>
                        switchToAccountModel(choice.key, choice.agentId, model.id, thinking.current)
                      }
                      className={cn(
                        'flex w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-colors duration-150 ease-out disabled:opacity-50',
                        isMobile ? 'min-h-11' : 'h-7',
                        FOCUS_RING_CLASS,
                        selected
                          ? cn(PICKER_ROW_SELECTED, 'font-medium text-foreground')
                          : 'text-secondary-foreground hover:bg-foreground/[0.06] hover:text-foreground'
                      )}
                    >
                      <AgentGlyph
                        templateId={cfg?.templateId ?? choice.agentId}
                        icon={cfg?.icon}
                        size={14}
                      />
                      <span className="min-w-0 flex-1 truncate">{model.label}</span>
                    </button>
                  )
                })
              )}
            </div>
          ))
        )}
      </div>
    </div>
  )

  const statusDotTooltip = isExhausted
    ? `路由池：${routeName} · 当前无可用槽位`
    : usingOutsideModel
      ? '临时使用池外模型（不改变 Bot 路由池）'
      : autoSwitched
        ? `路由池：${routeName} · 已自动切流至 #${activeSlotIndex >= 0 ? activeSlotIndex + 1 : 1} ${modelName}`
        : `路由池：${routeName} · 主选槽位 #${activeSlotIndex >= 0 ? activeSlotIndex + 1 : 1}`

  const pill = (
    <ComposerPill
      disabled={disabled}
      pending={busy || switching !== null}
      chevron={!compact}
      aria-label={`${routeName}. ${isExhausted ? '路由池不可用' : modelName}${thinkingName && !isExhausted ? `. ${thinkingName}` : ''}`}
      data-testid="agent-model-selector-trigger"
      data-pool-route={customPoolSelected ? 'custom' : 'auto'}
      data-auto-switched={autoSwitched ? 'true' : undefined}
      data-pool-exhausted={isExhausted ? 'true' : undefined}
      className={cn(
        'max-w-[240px] shrink-0 whitespace-nowrap',
        autoSwitched && !isExhausted && 'ring-1 ring-warning/35',
        isExhausted && 'text-destructive'
      )}
    >
      {customPoolSelected ? (
        <span
          data-testid="pool-status-dot"
          title={statusDotTooltip}
          aria-hidden="true"
          className={cn(
            'shrink-0 rounded-full',
            isExhausted
              ? 'size-1.5 bg-destructive'
              : usingOutsideModel
                ? 'size-1.5 bg-transparent ring-1 ring-muted-foreground'
                : autoSwitched
                  ? 'size-1.5 bg-warning animate-mark-pop motion-reduce:animate-none'
                  : 'size-[5px] bg-success/80'
          )}
        />
      ) : null}
      {!isExhausted ? (
        <AgentGlyph
          templateId={activeAgentConfig?.templateId ?? binding?.agentId ?? null}
          icon={activeAgentConfig?.icon}
          size={13}
        />
      ) : null}
      <span className="truncate">{isExhausted ? '路由池不可用' : modelName}</span>
      {!compact && !isExhausted && thinkingName ? (
        <span className="shrink-0 text-muted-foreground">{thinkingName}</span>
      ) : null}
    </ComposerPill>
  )

  const firstAvailableSlot = slots.find((item) => item.available)?.slot ?? null

  const panelBody = (
    <div
      data-testid="pool-composer-panel"
      className={cn('flex flex-col', isMobile ? 'w-full' : 'w-[320px] max-w-[calc(100vw-2rem)]')}
    >
      {/* Section 1: Header */}
      <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border px-2.5 py-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-xs font-medium text-foreground">{routeName}</span>
          {customPoolSelected ? (
            <span
              data-testid="pool-panel-status"
              className={cn(
                'shrink-0 text-2xs tabular-nums',
                isExhausted ? 'text-destructive' : 'text-muted-foreground'
              )}
            >
              {summary.available}/{summary.total}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="管理路由池"
          title="管理路由池"
          data-testid="pool-panel-manage"
          onClick={() => {
            setOpen(false)
            useSettingsModalStore.getState().openApp('model-pools')
          }}
          className={PANEL_ICON_BUTTON_CLASS}
        >
          <Settings size={13} aria-hidden="true" />
        </button>
      </div>

      {/* Mode C: POOL_EXHAUSTED Diagnostic Block */}
      {isExhausted ? (
        <div
          data-testid="pool-panel-exhausted"
          className="mx-1 mb-1.5 mt-1 rounded-md border-[0.5px] border-destructive/30 bg-destructive/[0.07] p-2.5"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <AlertTriangle size={13} className="shrink-0 text-destructive" aria-hidden="true" />
            <span className="truncate">「{routeName}」暂无可用槽位</span>
          </div>
          <p className="mt-1 text-xs tabular-nums text-muted-foreground">
            {summary.cooling} 个冷却中，{summary.paused + summary.disabled + summary.unavailable}{' '}
            个已暂停
            {summary.earliestUntilTs
              ? `（最早 ${formatCountdown(summary.earliestUntilTs, nowMs)} 后自动恢复）`
              : ''}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={switching !== null}
              data-testid="pool-panel-exhausted-retry"
              onClick={() => void handleClearCooldownsAndRetry()}
            >
              {summary.cooling > 0 ? '解除冷却并重试' : '全部启用并重试'}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="pool-panel-exhausted-outside"
              onClick={() => {
                setOutsideExpanded(true)
                window.setTimeout(() => outsideSearchRef.current?.focus(), 60)
              }}
            >
              临时选用池外模型
            </Button>
          </div>
        </div>
      ) : null}

      {/* Temporary out-of-pool indicator */}
      {usingOutsideModel ? (
        <div className="mx-1 mt-1 flex items-center justify-between gap-2 rounded-md bg-foreground/[0.04] px-2 py-1.5 text-2xs">
          <span className="truncate text-muted-foreground">当前正临时使用池外模型</span>
          {firstAvailableSlot ? (
            <button
              type="button"
              disabled={switching !== null}
              onClick={() => switchToSlot(firstAvailableSlot)}
              className={cn(
                'shrink-0 rounded font-medium text-foreground hover:underline',
                FOCUS_RING_CLASS
              )}
            >
              切回池内首选
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Section 2: Priority Slot List (custom pool) OR Full Model List (auto route) */}
      <div className="max-h-[400px] overflow-y-auto p-1">
        {customPoolSelected ? (
          <div className="flex flex-col gap-0.5" data-testid="pool-slot-list">
            {slots.length === 0 ? (
              <p className="px-2 py-4 text-center text-xs text-muted-foreground">
                该路由池还没有配置槽位。
              </p>
            ) : (
              slots.map((health) => {
                const slot = health.slot
                const account = choices.find((choice) => choice.key === slot.accountId)
                const modelLabel =
                  account?.models.find((model) => model.id === slot.modelId)?.label ?? slot.modelId
                const accountLabel = account?.label ?? slot.accountId
                const cfg = agentConfigs.find((item) => item.id === slot.agentId)
                const current =
                  !usingOutsideModel &&
                  binding?.accountId === slot.accountId &&
                  binding?.modelId === slot.modelId
                const isCooling = health.availability === 'cooldown'
                const isPaused = health.availability === 'paused'

                return (
                  <div
                    key={slot.id}
                    data-testid={`pool-slot-item-${health.index}`}
                    className={cn(
                      'group flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors duration-150 ease-out',
                      isMobile ? 'min-h-11' : 'min-h-10',
                      current
                        ? PICKER_ROW_SELECTED
                        : health.available
                          ? 'hover:bg-foreground/[0.06]'
                          : ''
                    )}
                  >
                    <span className="w-4 shrink-0 text-center text-2xs tabular-nums text-muted-foreground">
                      {health.index + 1}
                    </span>
                    <button
                      type="button"
                      disabled={disabled || busy || switching !== null || !health.available}
                      data-testid={`pool-slot-switch-${health.index}`}
                      onClick={() => switchToSlot(slot)}
                      className={cn(
                        'flex min-w-0 flex-1 items-center gap-2 rounded text-left disabled:cursor-not-allowed',
                        !health.available && 'opacity-60',
                        FOCUS_RING_CLASS
                      )}
                    >
                      <AgentGlyph
                        templateId={cfg?.templateId ?? slot.agentId}
                        icon={cfg?.icon}
                        size={15}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {modelLabel}
                          </span>
                          {slot.thinkingLevel ? (
                            <span className="shrink-0 text-2xs text-muted-foreground">
                              {slot.thinkingLevel}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                          <span className="truncate">{accountLabel}</span>
                          <span
                            data-testid={`pool-slot-status-${health.index}`}
                            className={cn(
                              'inline-flex shrink-0 items-center gap-1',
                              isCooling
                                ? 'tabular-nums text-warning'
                                : health.available && slot.requireConfirm
                                  ? 'text-warning/85'
                                  : 'text-muted-foreground'
                            )}
                          >
                            {isCooling ? (
                              <>
                                <span
                                  className="size-1.5 rounded-full bg-warning"
                                  aria-hidden="true"
                                />
                                冷却 {formatCountdown(health.untilTs, nowMs)}
                              </>
                            ) : isPaused || health.availability === 'disabled' ? (
                              <>
                                <span
                                  className="size-1.5 rounded-full bg-muted-foreground/45"
                                  aria-hidden="true"
                                />
                                {health.label}
                              </>
                            ) : slot.requireConfirm ? (
                              <>
                                <ShieldAlert size={10} aria-hidden="true" />
                                可用 · 需确认
                              </>
                            ) : (
                              <>
                                <span
                                  className="size-1.5 rounded-full bg-success"
                                  aria-hidden="true"
                                />
                                可用
                              </>
                            )}
                          </span>
                        </div>
                      </div>
                    </button>

                    {health.availability !== 'disabled' ? (
                      <button
                        type="button"
                        disabled={disabled || switching !== null}
                        data-testid={`pool-slot-toggle-${health.index}`}
                        aria-label={
                          health.availability === 'available'
                            ? `暂停 ${accountLabel}`
                            : `恢复 ${accountLabel}`
                        }
                        title={
                          health.availability === 'available'
                            ? '全局暂停此槽位'
                            : isCooling
                              ? '立即解除全局冷却'
                              : '全局启用此槽位'
                        }
                        onClick={(event) => {
                          event.stopPropagation()
                          void handleToggleSlotGlobal(
                            slot.accountId,
                            accountLabel,
                            health.availability === 'available'
                          )
                        }}
                        className={cn(
                          'shrink-0 transition-colors duration-150 ease-out disabled:opacity-50',
                          FOCUS_RING_CLASS,
                          health.availability === 'available'
                            ? 'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-foreground/[0.08] hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100'
                            : isCooling
                              ? 'h-5 rounded bg-warning/10 px-1.5 text-2xs font-medium text-warning hover:bg-warning/20'
                              : 'h-5 rounded bg-foreground/[0.06] px-1.5 text-2xs text-secondary-foreground hover:bg-foreground/10'
                        )}
                      >
                        {health.availability === 'available' ? (
                          <Pause size={12} aria-hidden="true" />
                        ) : isCooling ? (
                          '恢复'
                        ) : (
                          '启用'
                        )}
                      </button>
                    ) : null}
                  </div>
                )
              })
            )}
          </div>
        ) : (
          renderAccountModelList('auto')
        )}
      </div>

      {/* Section 3: Footer (Thinking tuning + Collapsible out-of-pool escape) */}
      <div className="flex flex-col gap-1 border-t-[0.5px] border-border p-1">
        {thinking.options.length > 0 ? (
          <div className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="shrink-0 text-2xs font-medium text-muted-foreground">思考档</span>
            <div className="flex flex-wrap justify-end gap-0.5">
              {thinking.options.map((option) => {
                const selected = option.value === thinking.current
                return (
                  <button
                    key={option.value}
                    type="button"
                    disabled={disabled}
                    aria-pressed={selected}
                    onClick={() => void pickThinking(option.value)}
                    className={cn(
                      'rounded-md px-2 py-0.5 text-2xs transition-colors duration-150 ease-out',
                      FOCUS_RING_CLASS,
                      selected
                        ? cn(PICKER_ROW_SELECTED, 'font-medium text-foreground')
                        : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground'
                    )}
                  >
                    {option.name}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        {customPoolSelected ? (
          <div className="flex flex-col">
            <button
              type="button"
              data-testid="pool-outside-toggle"
              aria-expanded={outsideExpanded}
              onClick={() => setOutsideExpanded((value) => !value)}
              className={cn(
                'flex h-7 w-full items-center justify-between rounded-md px-2 text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.05] hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              <span>临时选用池外模型</span>
              <ChevronDown
                size={12}
                aria-hidden="true"
                className={cn(
                  'transition-transform duration-200 ease-out motion-reduce:transition-none',
                  outsideExpanded && 'rotate-180'
                )}
              />
            </button>
            <div
              className={cn(
                'grid transition-[grid-template-rows] duration-200 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none',
                outsideExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
              )}
            >
              <div className="overflow-hidden">
                {outsideExpanded ? (
                  <div className="pt-1.5">{renderAccountModelList('outside')}</div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )

  if (isMobile) {
    return (
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetTrigger asChild disabled={disabled}>
          {pill}
        </SheetTrigger>
        <SheetContent side="bottom" className="p-0 pb-safe">
          <SheetTitle className="sr-only">{routeName}</SheetTitle>
          {panelBody}
        </SheetContent>
      </Sheet>
    )
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverAnchor asChild>
        <PopoverTrigger asChild disabled={disabled}>
          {pill}
        </PopoverTrigger>
      </PopoverAnchor>
      <AnimatedMenuContent
        open={open}
        align="end"
        side="top"
        sideOffset={12}
        collisionPadding={12}
        updatePositionStrategy="always"
        contentClassName="z-[100] max-w-[calc(100vw-1rem)]"
        surface="panel"
        className="p-0"
      >
        {panelBody}
      </AnimatedMenuContent>
    </Popover>
  )
}
