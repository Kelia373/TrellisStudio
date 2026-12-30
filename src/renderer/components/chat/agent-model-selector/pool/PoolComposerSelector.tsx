/**
 * The single in-session routing entry: the composer's bottom-right model pill.
 *
 * Collapsed: the actual effective model + thinking level; a tiny status dot
 * (normal vs amber auto-switch) when the session is bound to a custom pool.
 * Expanded:
 * - custom pool: only the pool's priority slots with live status and a
 *   global pause/resume toggle per slot; clicking a usable slot hot-switches;
 * - auto route: every available account/model; clicking hot-switches;
 * - bottom: thinking-level tuning + collapsible "临时选用池外模型" escape list.
 */

import { useEffect, useMemo, useState } from 'react'
import { ComposerPill } from '@/components/chat/ComposerPill'
import { flattenConfigOptionValues } from '@/components/chat/chat-input-bar-config'
import { ChevronDown, ChevronUp } from '@/components/icons'
import { usePoolAccountChoices } from '@/components/settings/model-pools/pool-choices'
import { AnimatedMenuContent } from '@/components/ui/animated-menu-content'
import { Popover, PopoverAnchor, PopoverTrigger } from '@/components/ui/popover'
import type { ModelPoolSlot } from '@/lib/model-pools-api'
import {
  annotatePoolSlots,
  effectivePoolId,
  isAutoPoolId,
  isKnownCustomPool,
  routeDisplayName,
  slotToPendingBinding
} from '@/lib/routing-model'
import { useAcpStore } from '@/stores/acp-store'
import { poolById, useModelPoolsStore } from '@/stores/model-pools-store'
import {
  hotSwitchSession,
  leavePoolTemporarily,
  syncSessionBindingFromLive,
  togglePoolAccountPaused
} from '@/stores/pool-routing-actions'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'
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
  const [switching, setSwitching] = useState<string | null>(null)
  const binding = useSessionBindingsStore((state) => state.bindings[sessionId])
  const autoSwitchedAt = useSessionBindingsStore((state) => state.autoSwitchedAt[sessionId] ?? null)
  const pools = useModelPoolsStore((state) => state.pools)
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const session = useAcpStore((state) => state.sessions[sessionId])
  const choices = usePoolAccountChoices()
  const loadBinding = useSessionBindingsStore((state) => state.loadBinding)

  useEffect(() => {
    if (!binding) void loadBinding(sessionId)
  }, [binding, loadBinding, sessionId])

  useEffect(() => {
    const onOpenOutside = (event: Event): void => {
      const detail = (event as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId !== sessionId) return
      setOutsideExpanded(true)
      setOpen(true)
    }
    window.addEventListener(OPEN_OUTSIDE_MODELS_EVENT, onOpenOutside)
    return () => window.removeEventListener(OPEN_OUTSIDE_MODELS_EVENT, onOpenOutside)
  }, [sessionId])

  const poolId = effectivePoolId(binding?.poolId)
  const customPoolSelected = !isAutoPoolId(poolId) && isKnownCustomPool(poolId, pools)
  const pool = poolById(pools, poolId)
  const slots = useMemo(
    () => (customPoolSelected ? annotatePoolSlots(pool, cooldowns, Date.now()) : []),
    [cooldowns, customPoolSelected, pool]
  )
  const thinking = thinkingInfo(session)
  const modelName = modelDisplayName(session, binding?.modelId)
  const thinkingName =
    thinking.options.find((option) => option.value === thinking.current)?.name ?? null
  const routeName = routeDisplayName(poolId, pools)
  const autoSwitched = autoSwitchedAt !== null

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
      hotSwitchSession(sessionId, slotToPendingBinding(slot, poolId), { autoSwitched: true })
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

  const pickThinking = async (value: string): Promise<void> => {
    if (!thinking.optionId) return
    await useAcpStore.getState().setConfigOption(sessionId, thinking.optionId, value)
    await syncSessionBindingFromLive(sessionId)
  }

  const renderAccountModelList = (targetPool: 'auto' | 'outside'): React.JSX.Element => (
    <div
      className="flex max-h-72 flex-col gap-2 overflow-y-auto"
      data-testid={`pool-models-${targetPool}`}
    >
      {choices.map((choice) => (
        <div key={choice.key} className="flex flex-col gap-1">
          <div className="px-1 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {choice.label}
          </div>
          <div className="flex flex-wrap gap-1">
            {choice.models.length === 0 ? (
              <span className="px-1 text-2xs text-muted-foreground">暂无可用模型</span>
            ) : (
              choice.models.map((model) => {
                const selected =
                  binding?.modelId === model.id && binding?.agentId === choice.agentId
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
                    className={
                      selected
                        ? 'rounded-md border border-foreground/20 bg-foreground/10 px-2 py-1 text-left text-2xs font-medium text-foreground'
                        : 'rounded-md border border-transparent px-2 py-1 text-left text-2xs text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                    }
                  >
                    {model.label}
                  </button>
                )
              })
            )}
          </div>
        </div>
      ))}
    </div>
  )

  const pill = (
    <ComposerPill
      disabled={disabled}
      pending={busy || switching !== null}
      chevron={!compact}
      aria-label={`${routeName}. ${modelName}${thinkingName ? `. ${thinkingName}` : ''}`}
      data-testid="agent-model-selector-trigger"
      data-pool-route={customPoolSelected ? 'custom' : 'auto'}
      data-auto-switched={autoSwitched ? 'true' : undefined}
      className={
        autoSwitched
          ? 'max-w-[240px] shrink-0 whitespace-nowrap text-warning'
          : 'max-w-[240px] shrink-0 whitespace-nowrap'
      }
    >
      {customPoolSelected ? (
        <span
          data-testid="pool-status-dot"
          title={autoSwitched ? `${routeName} · 已自动切流` : `${routeName} · 正常`}
          aria-hidden="true"
          className={
            autoSwitched
              ? 'size-1.5 shrink-0 rounded-full bg-warning'
              : 'size-1.5 shrink-0 rounded-full bg-success'
          }
        />
      ) : null}
      <span className="truncate">{modelName}</span>
      {!compact && thinkingName ? (
        <span className="shrink-0 text-muted-foreground">{thinkingName}</span>
      ) : null}
    </ComposerPill>
  )

  return (
    <Popover open={open} onOpenChange={setOpen}>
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
        <div
          data-testid="pool-composer-panel"
          className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3 p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-foreground">{routeName}</div>
              <div className="text-2xs text-muted-foreground">
                {customPoolSelected ? '按优先级路由 · 点击可用槽位热切' : '全部可用账户与模型'}
              </div>
            </div>
            {customPoolSelected ? (
              <span
                data-testid="pool-panel-status"
                className={
                  autoSwitched
                    ? 'shrink-0 rounded-full bg-warning/15 px-2 py-0.5 text-2xs text-warning'
                    : 'shrink-0 rounded-full bg-success/15 px-2 py-0.5 text-2xs text-success'
                }
              >
                {autoSwitched ? '已自动切流' : '正常'}
              </span>
            ) : null}
          </div>

          {customPoolSelected ? (
            <div className="flex flex-col gap-1.5" data-testid="pool-slot-list">
              {slots.length === 0 ? (
                <p className="rounded-md border border-dashed border-border px-2 py-3 text-center text-2xs text-muted-foreground">
                  该路由池还没有可用槽位。
                </p>
              ) : (
                slots.map((health) => {
                  const slot = health.slot
                  const account = choices.find((choice) => choice.key === slot.accountId)
                  const modelLabel =
                    account?.models.find((model) => model.id === slot.modelId)?.label ??
                    slot.modelId
                  const accountLabel = account?.label ?? slot.accountId
                  const current =
                    binding?.accountId === slot.accountId && binding?.modelId === slot.modelId
                  return (
                    <div
                      key={slot.id}
                      data-testid={`pool-slot-item-${health.index}`}
                      className={
                        current
                          ? 'flex items-center gap-2 rounded-lg border border-foreground/20 bg-foreground/[0.04] px-2 py-1.5'
                          : 'flex items-center gap-2 rounded-lg border border-border bg-card px-2 py-1.5'
                      }
                    >
                      <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground/[0.06] text-2xs text-muted-foreground">
                        {health.index + 1}
                      </span>
                      <button
                        type="button"
                        disabled={disabled || busy || switching !== null || !health.available}
                        data-testid={`pool-slot-switch-${health.index}`}
                        onClick={() => switchToSlot(slot)}
                        className="flex min-w-0 flex-1 flex-col text-left disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="truncate text-xs font-medium text-foreground">
                          {modelLabel}
                        </span>
                        <span className="truncate text-2xs text-muted-foreground">
                          {accountLabel}
                          {slot.thinkingLevel ? ` · ${slot.thinkingLevel}` : ''}
                        </span>
                      </button>
                      <span
                        data-testid={`pool-slot-status-${health.index}`}
                        className={
                          health.availability === 'available'
                            ? 'shrink-0 text-2xs text-muted-foreground'
                            : 'shrink-0 text-2xs text-warning'
                        }
                      >
                        {health.label}
                      </span>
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
                          onClick={() =>
                            void togglePoolAccountPaused(
                              slot.accountId,
                              health.availability === 'available'
                            )
                          }
                          className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-2xs text-secondary-foreground transition-colors duration-150 hover:bg-foreground/[0.05]"
                        >
                          {health.availability === 'available' ? '暂停' : '恢复'}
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

          {thinking.options.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-border pt-2">
              <span className="text-2xs font-medium text-muted-foreground">思考档</span>
              <div className="flex flex-wrap gap-1">
                {thinking.options.map((option) => {
                  const selected = option.value === thinking.current
                  return (
                    <button
                      key={option.value}
                      type="button"
                      disabled={disabled}
                      aria-pressed={selected}
                      onClick={() => void pickThinking(option.value)}
                      className={
                        selected
                          ? 'rounded-md border border-foreground/20 bg-foreground/10 px-2 py-0.5 text-2xs font-medium text-foreground'
                          : 'rounded-md border border-transparent px-2 py-0.5 text-2xs text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                      }
                    >
                      {option.name}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <div className="flex flex-col gap-2 border-t border-border pt-2">
            <button
              type="button"
              data-testid="pool-outside-toggle"
              onClick={() => setOutsideExpanded((value) => !value)}
              className="inline-flex items-center justify-between rounded-md px-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span>临时选用池外模型</span>
              {outsideExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
            {outsideExpanded ? renderAccountModelList('outside') : null}
          </div>
        </div>
      </AnimatedMenuContent>
    </Popover>
  )
}
