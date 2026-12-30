/**
 * Bot routing picker for "New bot" and Bot Settings → 智能体 & 模型.
 *
 * Naming law (Item 222): the top-level selector, home summary and new-bot
 * dialog show ONLY `自动路由` or the user's custom pool name — never a vendor
 * or model name. Selecting `自动路由` reveals the optional default model and
 * thinking level for new sessions; selecting a custom pool shows a read-only
 * priority list with live health and a link to manage pools.
 */

import { useEffect } from 'react'
import { BotModelPicker } from '@/components/bots/BotModelPicker'
import { ChevronRight } from '@/components/icons'
import { usePoolAccountChoices } from '@/components/settings/model-pools/pool-choices'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { EngineBinding } from '@/lib/bots-api'
import { AUTO_POOL_ID, AUTO_POOL_NAME } from '@/lib/model-pools-api'
import { annotatePoolSlots, effectivePoolId, isKnownCustomPool } from '@/lib/routing-model'
import { customPools, useModelPoolsStore } from '@/stores/model-pools-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'

export interface BotRoutingPickerProps {
  value: EngineBinding
  cwd?: string
  disabled?: boolean
  keepInactiveSelection?: boolean
  /** New-bot dialog hides the detailed slot list (naming law: only the pool name shows). */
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
  const accountChoices = usePoolAccountChoices()

  useEffect(() => {
    if (!loaded) void refresh()
  }, [loaded, refresh])

  const rawPoolId = effectivePoolId(value.poolId)
  const selectedPoolId =
    rawPoolId === AUTO_POOL_ID || isKnownCustomPool(rawPoolId, pools) ? rawPoolId : AUTO_POOL_ID
  const choices = customPools(pools)
  const selectedPool = choices.find((pool) => pool.id === selectedPoolId) ?? null

  const handlePoolChange = (nextId: string): void => {
    if (nextId === AUTO_POOL_ID) {
      onChange({ ...value, poolId: AUTO_POOL_ID, accountId: null })
      return
    }
    onChange({ ...value, poolId: nextId })
  }

  return (
    <div className="flex min-w-0 flex-col gap-2.5" data-testid="bot-routing-picker">
      <Select value={selectedPoolId} disabled={disabled} onValueChange={handlePoolChange}>
        <SelectTrigger
          aria-label="路由池"
          data-testid="bot-routing-select"
          className="h-8 min-w-[180px] text-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={AUTO_POOL_ID}>{AUTO_POOL_NAME}</SelectItem>
          {choices.map((pool) => (
            <SelectItem key={pool.id} value={pool.id}>
              {pool.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {selectedPool ? (
        showPoolSummary ? (
          <div
            data-testid="bot-routing-pool-summary"
            className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2.5"
          >
            {selectedPool.entries.length === 0 ? (
              <p className="text-2xs text-muted-foreground">该路由池还没有槽位。</p>
            ) : (
              <ol className="flex flex-col gap-1">
                {annotatePoolSlots(selectedPool, cooldowns, Date.now()).map((health) => {
                  const account = accountChoices.find(
                    (choice) => choice.key === health.slot.accountId
                  )
                  const accountLabel = account?.label ?? health.slot.accountId
                  const modelLabel =
                    account?.models.find((model) => model.id === health.slot.modelId)?.label ??
                    health.slot.modelId
                  return (
                    <li
                      key={health.slot.id}
                      data-testid={`bot-routing-slot-${health.index}`}
                      className="flex items-center gap-2 text-2xs"
                    >
                      <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground/[0.06] text-muted-foreground">
                        {health.index + 1}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-secondary-foreground">
                        {accountLabel} · {modelLabel}
                      </span>
                      <span
                        className={
                          health.availability === 'available'
                            ? 'shrink-0 text-muted-foreground'
                            : 'shrink-0 text-warning'
                        }
                      >
                        {health.label}
                      </span>
                    </li>
                  )
                })}
              </ol>
            )}
            <p className="text-2xs text-muted-foreground">新建会话与后续派单按此优先级自动路由。</p>
          </div>
        ) : (
          <p
            data-testid="bot-routing-pool-note"
            className="rounded-lg border border-border bg-card px-2.5 py-2 text-2xs text-muted-foreground"
          >
            新建会话与后续派单按该路由池的优先级自动路由。
          </p>
        )
      ) : (
        <div className="flex flex-col gap-1.5" data-testid="bot-routing-auto-defaults">
          <span className="text-2xs text-muted-foreground">
            默认模型与思考档（仅用于新建会话的初始值，不影响已有会话）
          </span>
          <BotModelPicker
            value={value}
            cwd={cwd}
            disabled={disabled}
            keepInactiveSelection={keepInactiveSelection}
            onChange={(next) => onChange({ ...next, poolId: AUTO_POOL_ID, accountId: null })}
          />
        </div>
      )}

      <button
        type="button"
        data-testid="bot-routing-manage"
        onClick={() => useSettingsModalStore.getState().openApp('model-pools')}
        className="inline-flex w-fit items-center gap-1 rounded-md text-2xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground"
      >
        管理路由池
        <ChevronRight size={11} aria-hidden="true" />
      </button>
    </div>
  )
}
