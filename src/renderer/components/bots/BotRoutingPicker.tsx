/**
 * Bot routing picker for "New bot" and Bot Settings → 智能体 & 模型.
 *
 * Naming law (Item 222): the top-level selector, home summary and new-bot
 * dialog show ONLY `自动路由` or the user's custom pool name — never a vendor
 * or model name. In Bot settings, selecting `自动路由` reveals the optional
 * default model and thinking level for new sessions; selecting a custom pool
 * shows a read-only priority list with live health and a link to manage pools.
 */

import { useEffect, useMemo } from 'react'
import { BotModelPicker } from '@/components/bots/BotModelPicker'
import { AgentGlyph } from '@/components/chat/AgentGlyph'
import { ExternalLink, Plus, ShieldAlert } from '@/components/icons'
import {
  resolvePoolAccountChoice,
  usePoolAccountChoices
} from '@/components/settings/model-pools/pool-choices'
import {
  formatCountdown,
  summarizePoolHealth,
  useCooldownTicker
} from '@/components/settings/model-pools/pool-ui-helpers'
import { SETTINGS_CARD_CLASS } from '@/components/settings/SettingsGroup'
import { SettingsNotice } from '@/components/settings/SettingsNotice'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import type { EngineBinding } from '@/lib/bots-api'
import { AUTO_POOL_ID, AUTO_POOL_NAME } from '@/lib/model-pools-api'
import { annotatePoolSlots, effectivePoolId, isKnownCustomPool } from '@/lib/routing-model'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { customPools, useModelPoolsStore } from '@/stores/model-pools-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'

const CREATE_POOL_SENTINEL = '__create_pool__'

export interface BotRoutingPickerProps {
  value: EngineBinding
  cwd?: string
  disabled?: boolean
  keepInactiveSelection?: boolean
  /** New-bot dialog hides the detailed slot list and default model picker (naming law). */
  showPoolSummary?: boolean
  onChange: (next: EngineBinding) => void
}

export function BotRoutingPicker({
  value,
  cwd = '',
  disabled = false,
  keepInactiveSelection = true,
  showPoolSummary = true,
  onChange
}: BotRoutingPickerProps): React.JSX.Element {
  const pools = useModelPoolsStore((state) => state.pools)
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const loaded = useModelPoolsStore((state) => state.loaded)
  const refresh = useModelPoolsStore((state) => state.refresh)
  const agentConfigs = useAcpStore((state) => state.agentConfigs ?? [])
  const accountChoices = usePoolAccountChoices()
  const accountAvailability = useAccountAvailability().snapshot

  useEffect(() => {
    if (!loaded) void refresh()
  }, [loaded, refresh])

  const rawPoolId = effectivePoolId(value.poolId)
  const selectedPoolId =
    rawPoolId === AUTO_POOL_ID || isKnownCustomPool(rawPoolId, pools) ? rawPoolId : AUTO_POOL_ID
  const choices = useMemo(() => customPools(pools), [pools])
  const selectedPool = choices.find((pool) => pool.id === selectedPoolId) ?? null

  const hasCooling = useMemo(
    () => Object.values(cooldowns).some((row) => row.status === 'cooldown'),
    [cooldowns]
  )
  const nowMs = useCooldownTicker(showPoolSummary && Boolean(selectedPool) && hasCooling)

  const selectedSlots = useMemo(
    () =>
      selectedPool ? annotatePoolSlots(selectedPool, cooldowns, nowMs, accountAvailability) : [],
    [selectedPool, cooldowns, nowMs, accountAvailability]
  )
  const selectedSummary = useMemo(() => summarizePoolHealth(selectedSlots), [selectedSlots])

  const openManagePools = (): void => {
    useSettingsModalStore.getState().openApp('model-pools')
  }

  const handlePoolChange = (nextId: string): void => {
    if (nextId === CREATE_POOL_SENTINEL) {
      openManagePools()
      return
    }
    if (nextId === AUTO_POOL_ID) {
      onChange({ ...value, poolId: AUTO_POOL_ID, accountId: null })
      return
    }
    // A custom pool resolves every launch field from its slots: clear the old
    // auto-route agent/model/provider defaults so they cannot leak into it.
    onChange({
      ...value,
      poolId: nextId,
      accountId: null,
      agentId: null,
      providerId: null,
      model: null,
      thoughtLevel: null
    })
  }

  return (
    <div className="flex min-w-0 flex-col gap-2.5" data-testid="bot-routing-picker">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={selectedPoolId} disabled={disabled} onValueChange={handlePoolChange}>
          <SelectTrigger
            aria-label="路由策略"
            data-testid="bot-routing-select"
            className="h-9 min-w-[180px] flex-1 text-sm"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={AUTO_POOL_ID}>{AUTO_POOL_NAME}</SelectItem>
            {choices.length > 0 ? <SelectSeparator /> : null}
            {choices.map((pool) => {
              const summary = summarizePoolHealth(
                annotatePoolSlots(pool, cooldowns, nowMs, accountAvailability)
              )
              return (
                <SelectItem key={pool.id} value={pool.id}>
                  <span className="flex w-full items-center justify-between gap-3">
                    <span className="truncate">{pool.name}</span>
                    {summary.total > 0 ? (
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {summary.available}/{summary.total}
                      </span>
                    ) : null}
                  </span>
                </SelectItem>
              )
            })}
            <SelectSeparator />
            <SelectItem value={CREATE_POOL_SENTINEL} data-testid="bot-routing-create-option">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <Plus size={12} aria-hidden="true" />
                新建路由池…
              </span>
            </SelectItem>
          </SelectContent>
        </Select>

        {!showPoolSummary && choices.length === 0 ? (
          <button
            type="button"
            data-testid="bot-routing-manage"
            onClick={openManagePools}
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground',
              FOCUS_RING_CLASS
            )}
          >
            创建自定义池
            <ExternalLink size={12} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {!showPoolSummary ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p
            data-testid={selectedPool ? 'bot-routing-pool-note' : 'bot-routing-auto-note'}
            className="text-xs leading-relaxed text-muted-foreground"
          >
            {selectedPool
              ? '新建会话与后续派单按该路由池的优先级自动路由。'
              : '使用全局已激活账户，新建会话后可在右下角随时热切模型。'}
          </p>
          {choices.length > 0 ? (
            <button
              type="button"
              data-testid="bot-routing-manage"
              onClick={openManagePools}
              className={cn(
                'inline-flex shrink-0 items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground',
                FOCUS_RING_CLASS
              )}
            >
              管理路由池
              <ExternalLink size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <p className="text-xs leading-relaxed text-muted-foreground">
            修改仅影响新建会话与后续派单，不会中断或改写已有历史会话。
          </p>

          {selectedPool ? (
            <div className="flex flex-col gap-2" data-testid="bot-routing-pool-summary">
              <div className="flex items-center justify-between gap-2">
                <span className="text-2xs font-medium text-muted-foreground">
                  池内优先级顺序（只读）
                </span>
                <button
                  type="button"
                  data-testid="bot-routing-manage"
                  onClick={openManagePools}
                  className={cn(
                    'inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground',
                    FOCUS_RING_CLASS
                  )}
                >
                  管理路由池
                  <ExternalLink size={12} aria-hidden="true" />
                </button>
              </div>

              <div
                className={cn(
                  SETTINGS_CARD_CLASS,
                  'flex flex-col divide-y-[0.5px] divide-border/70 overflow-hidden'
                )}
              >
                {selectedSlots.length === 0 ? (
                  <p className="px-3 py-3 text-xs text-muted-foreground">该路由池还没有槽位。</p>
                ) : (
                  <ol className="flex flex-col divide-y-[0.5px] divide-border/70">
                    {selectedSlots.map((health) => {
                      const slot = health.slot
                      const account = resolvePoolAccountChoice(accountChoices, slot.accountId)
                      const accountLabel = account?.label ?? slot.accountId
                      const modelLabel =
                        account?.models.find((model) => model.id === slot.modelId)?.label ??
                        slot.modelId
                      const agentConfig = agentConfigs.find((cfg) => cfg.id === slot.agentId)
                      return (
                        <li
                          key={slot.id}
                          data-testid={`bot-routing-slot-${health.index}`}
                          className="flex min-h-10 items-center gap-2 px-3 py-2 text-xs"
                        >
                          <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm bg-foreground/[0.06] text-2xs font-medium tabular-nums text-secondary-foreground">
                            {health.index + 1}
                          </span>
                          <AgentGlyph
                            templateId={agentConfig?.templateId ?? slot.agentId}
                            icon={agentConfig?.icon}
                            size={14}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs text-foreground">
                              <span className="text-muted-foreground">{accountLabel}</span>
                              <span className="mx-1 text-muted-foreground/60">·</span>
                              <span className="font-medium">{modelLabel}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
                              <span>
                                {slot.thinkingLevel ? `思考：${slot.thinkingLevel}` : '模型默认'}
                              </span>
                              {slot.requireConfirm ? (
                                <span className="inline-flex items-center gap-0.5 text-warning/85">
                                  <ShieldAlert size={11} aria-hidden="true" />
                                  需确认
                                </span>
                              ) : null}
                            </div>
                          </div>
                          {health.availability === 'available' ? (
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                              <span
                                className="size-1.5 shrink-0 rounded-full bg-success"
                                aria-hidden="true"
                              />
                              可用
                            </span>
                          ) : health.availability === 'cooldown' ? (
                            <span className="inline-flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-warning">
                              <span
                                className="size-1.5 shrink-0 rounded-full bg-warning"
                                aria-hidden="true"
                              />
                              {formatCountdown(health.untilTs, nowMs)}
                            </span>
                          ) : (
                            <span
                              className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
                              title={health.unavailableReason}
                            >
                              <span
                                className="size-1.5 shrink-0 rounded-full bg-muted-foreground/45"
                                aria-hidden="true"
                              />
                              {health.availability === 'paused'
                                ? '已暂停'
                                : health.availability === 'unavailable'
                                  ? '不可用'
                                  : '已停用'}
                            </span>
                          )}
                        </li>
                      )
                    })}
                  </ol>
                )}
              </div>

              {selectedSummary.exhausted ? (
                <SettingsNotice tone="warning" data-testid="bot-routing-pool-exhausted-notice">
                  当前池内所有槽位均冷却或已暂停，可前往路由池解除冷却。
                </SettingsNotice>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5" data-testid="bot-routing-auto-defaults">
              <div className="flex items-center justify-between gap-2">
                <span className="text-2xs font-medium text-muted-foreground">新建会话默认值</span>
                <button
                  type="button"
                  data-testid="bot-routing-manage"
                  onClick={openManagePools}
                  className={cn(
                    'inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground',
                    FOCUS_RING_CLASS
                  )}
                >
                  管理路由池
                  <ExternalLink size={12} aria-hidden="true" />
                </button>
              </div>
              <BotModelPicker
                value={value}
                cwd={cwd}
                disabled={disabled}
                keepInactiveSelection={keepInactiveSelection}
                onChange={(next) => onChange({ ...next, poolId: AUTO_POOL_ID })}
              />
            </div>
          )}
        </>
      )}
    </div>
  )
}
