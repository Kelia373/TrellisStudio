import { useEffect, useState } from 'react'
import { ChevronDown, ChevronUp, Plus, Trash2 } from '@/components/icons'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { Button } from '@/components/ui/button'
import type { ModelPool } from '@/lib/model-pools-api'
import { annotatePoolSlots, routeDisplayName } from '@/lib/routing-model'
import { customPools, useModelPoolsStore } from '@/stores/model-pools-store'
import { CooldownPanel } from './CooldownPanel'
import { PoolEditor } from './PoolEditor'

function PoolSummaryCard({
  pool,
  onEdit,
  onDelete
}: {
  pool: ModelPool
  onEdit: () => void
  onDelete: () => void
}): React.JSX.Element {
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const [expanded, setExpanded] = useState(false)
  const slots = annotatePoolSlots(pool, cooldowns, Date.now())

  return (
    <div
      data-testid={`pool-card-${pool.id}`}
      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3"
    >
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground">{pool.name}</div>
          <div className="text-2xs text-muted-foreground">
            {pool.entries.length} 个槽位 · 按优先级自动切流
          </div>
        </div>
        <Button type="button" size="xs" variant="outline" onClick={onEdit}>
          编辑
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`删除路由池 ${pool.name}`}
          onClick={onDelete}
        >
          <Trash2 size={12} />
        </Button>
      </div>
      <div className="flex flex-col gap-1">
        {(expanded ? slots : slots.slice(0, 2)).map((health) => (
          <div
            key={health.slot.id}
            className="flex items-center gap-2 rounded-md bg-muted/40 px-2 py-1 text-2xs"
          >
            <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-foreground/[0.06] text-muted-foreground">
              {health.index + 1}
            </span>
            <span className="min-w-0 flex-1 truncate text-secondary-foreground">
              {health.slot.accountId} · {health.slot.modelId}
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
          </div>
        ))}
        {slots.length > 2 ? (
          <button
            type="button"
            className="inline-flex items-center gap-1 self-start px-1 text-2xs text-muted-foreground hover:text-foreground"
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            {expanded ? '收起' : `展开其余 ${slots.length - 2} 个槽位`}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/**
 * Settings → 路由池: custom pool CRUD, slot order/health, and the shared
 * cooldown table with one-click resume.
 */
export function ModelPoolsSettings(): React.JSX.Element {
  const pools = useModelPoolsStore((state) => state.pools)
  const loaded = useModelPoolsStore((state) => state.loaded)
  const refresh = useModelPoolsStore((state) => state.refresh)
  const removePool = useModelPoolsStore((state) => state.removePool)
  const [editing, setEditing] = useState<ModelPool | null | 'new'>(null)

  useEffect(() => {
    void refresh()
  }, [refresh])

  const poolsCustom = customPools(pools)
  const editingPool = editing === 'new' ? null : editing

  return (
    <SettingsSection id="model-pools">
      <SettingsGroup
        title="路由池"
        description="默认「自动路由」零配置使用全部可用账户。创建自定义池后，可为它编排优先级、切前确认与共享冷却。"
      >
        <SettingsCard>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 font-medium text-foreground">
                  {routeDisplayName('auto', pools)}
                </span>
                <span className="text-muted-foreground">内置 · 不做筛选，不自动切流</span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="pool-new"
                onClick={() => setEditing('new')}
              >
                <Plus />
                新建路由池
              </Button>
            </div>

            {editing !== null ? (
              <PoolEditor
                key={editing === 'new' ? 'new' : editing.id}
                pool={editingPool}
                onDone={() => setEditing(null)}
              />
            ) : null}

            {!loaded ? (
              <p className="text-xs text-muted-foreground">正在加载路由池…</p>
            ) : poolsCustom.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                还没有自定义路由池。新建后，Bot 设置里才会出现自定义池选项。
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-2 @[48rem]/settings:grid-cols-2">
                {poolsCustom.map((pool) => (
                  <PoolSummaryCard
                    key={pool.id}
                    pool={pool}
                    onEdit={() => setEditing(pool)}
                    onDelete={() => void removePool(pool.id)}
                  />
                ))}
              </div>
            )}
          </div>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="共享冷却与暂停"
        description="限流、额度耗尽或手动暂停会写入全局冷却表；恢复后所有窗口与路由池立即重新可用。"
      >
        <SettingsCard>
          <CooldownPanel />
        </SettingsCard>
      </SettingsGroup>
    </SettingsSection>
  )
}
