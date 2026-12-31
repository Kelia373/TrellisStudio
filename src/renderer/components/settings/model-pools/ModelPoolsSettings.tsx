import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { AgentGlyph } from '@/components/chat/AgentGlyph'
import {
  ArrowDown,
  ArrowUp,
  Edit,
  ExternalLink,
  GripVertical,
  Layers,
  Plus,
  ShieldAlert,
  Trash2
} from '@/components/icons'
import { RowMenu } from '@/components/settings/RowMenu'
import { SettingsEmptyState } from '@/components/settings/SettingsEmptyState'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import type { ModelPool, ModelPoolSlot } from '@/lib/model-pools-api'
import { annotatePoolSlots, blockingCooldownForAccount } from '@/lib/routing-model'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { customPools, DEFAULT_RETRY_POLICY, useModelPoolsStore } from '@/stores/model-pools-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { CooldownPanel } from './CooldownPanel'
import {
  type PoolAccountChoice,
  resolvePoolAccountChoice,
  usePoolAccountChoices
} from './pool-choices'
import {
  formatCountdown,
  MAX_POOL_NAME_LENGTH,
  summarizePoolHealth,
  useCooldownTicker,
  validatePoolName
} from './pool-ui-helpers'
import { SlotEditorDialog } from './SlotEditorDialog'

interface CustomPoolSectionProps {
  pool: ModelPool
  allPools: readonly ModelPool[]
  choices: readonly PoolAccountChoice[]
  nowMs: number
  onRequestDelete: (pool: ModelPool) => void
  onOpenSlotDialog: (pool: ModelPool, slot: ModelPoolSlot | null, index: number) => void
}

function CustomPoolSection({
  pool,
  allPools,
  choices,
  nowMs,
  onRequestDelete,
  onOpenSlotDialog
}: CustomPoolSectionProps): React.JSX.Element {
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const savePool = useModelPoolsStore((state) => state.savePool)
  const resumePoolCooldown = useModelPoolsStore((state) => state.resumePoolCooldown)
  const agentConfigs = useAcpStore((state) => state.agentConfigs ?? [])
  const accountAvailability = useAccountAvailability().snapshot

  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState(pool.name)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dropTargetIndex, setDropTargetIndex] = useState<number | null>(null)
  const [liveAnnouncement, setLiveAnnouncement] = useState('')

  const slots = useMemo(
    () => annotatePoolSlots(pool, cooldowns, nowMs, accountAvailability),
    [pool, cooldowns, nowMs, accountAvailability]
  )
  const summary = useMemo(() => summarizePoolHealth(slots), [slots])
  const firstAvailableIndex = slots.find((item) => item.available)?.index ?? -1

  const persistEntries = async (nextEntries: ModelPoolSlot[], message?: string): Promise<void> => {
    setBusy(true)
    const outcome = await savePool({
      id: pool.id,
      name: pool.name,
      entries: nextEntries,
      retryPolicy: pool.retryPolicy ?? { ...DEFAULT_RETRY_POLICY }
    })
    setBusy(false)
    if (outcome.ok && message) {
      setLiveAnnouncement(message)
    }
  }

  const handleRenameSubmit = async (): Promise<void> => {
    const error = validatePoolName(renameDraft, allPools, pool.id)
    if (error) {
      setRenameError(error)
      return
    }
    const trimmed = renameDraft.trim()
    if (trimmed === pool.name) {
      setRenaming(false)
      setRenameError(null)
      return
    }
    setBusy(true)
    const outcome = await savePool({
      id: pool.id,
      name: trimmed,
      entries: pool.entries,
      retryPolicy: pool.retryPolicy ?? { ...DEFAULT_RETRY_POLICY }
    })
    setBusy(false)
    if (outcome.ok) {
      toast.success('路由池名称已更新')
      setRenaming(false)
      setRenameError(null)
    }
  }

  const moveSlot = (fromIndex: number, toIndex: number): void => {
    if (fromIndex === toIndex || toIndex < 0 || toIndex >= pool.entries.length) return
    const next = [...pool.entries]
    const [moved] = next.splice(fromIndex, 1)
    if (!moved) return
    next.splice(toIndex, 0, moved)
    void persistEntries(next, `已将槽位移动到第 ${toIndex + 1} 位`)
  }

  const toggleSlotField = (index: number, patch: Partial<ModelPoolSlot>): void => {
    const next = pool.entries.map((item, i) => (i === index ? { ...item, ...patch } : item))
    void persistEntries(next)
  }

  const removeSlot = (index: number): void => {
    const next = pool.entries.filter((_, i) => i !== index)
    void persistEntries(next, '已移除槽位')
  }

  const resumeAllCooling = async (): Promise<void> => {
    const coolingKeys = Array.from(
      new Set(
        slots
          .filter((item) => item.availability === 'cooldown')
          .map(
            (item) =>
              blockingCooldownForAccount(item.slot.accountId, cooldowns, nowMs, accountAvailability)
                ?.accountKey ?? item.slot.accountId
          )
      )
    )
    if (coolingKeys.length === 0) return
    setBusy(true)
    await Promise.all(coolingKeys.map((key) => resumePoolCooldown(key)))
    setBusy(false)
    toast.success('已解除该路由池的冷却状态')
  }

  const healthSummaryNode = (
    <span className="inline-flex flex-wrap items-center gap-x-1.5 text-xs tabular-nums text-muted-foreground">
      {summary.total === 0 ? (
        <span>暂无槽位</span>
      ) : summary.exhausted ? (
        <span className="text-destructive">全部不可用</span>
      ) : (
        <span>
          {summary.available}/{summary.total} 槽位可用
        </span>
      )}
      {summary.cooling > 0 ? (
        <span className="text-warning">· {summary.cooling} 冷却中</span>
      ) : null}
    </span>
  )

  return (
    <SettingsGroup
      data-testid={`pool-card-${pool.id}`}
      title={
        renaming ? (
          <div className="flex w-full flex-col gap-1.5">
            <Input
              value={renameDraft}
              maxLength={MAX_POOL_NAME_LENGTH}
              disabled={busy}
              autoFocus
              aria-label="重命名路由池"
              data-testid={`pool-rename-input-${pool.id}`}
              className="h-8 text-xs"
              onChange={(event) => {
                setRenameDraft(event.target.value)
                setRenameError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleRenameSubmit()
                } else if (event.key === 'Escape') {
                  setRenaming(false)
                  setRenameDraft(pool.name)
                  setRenameError(null)
                }
              }}
            />
            {renameError ? <p className="text-2xs text-destructive">{renameError}</p> : null}
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setRenaming(false)
                  setRenameDraft(pool.name)
                  setRenameError(null)
                }}
              >
                取消
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={busy}
                onClick={() => void handleRenameSubmit()}
              >
                保存
              </Button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onDoubleClick={() => {
              setRenameDraft(pool.name)
              setRenameError(null)
              setRenaming(true)
            }}
            title="双击重命名"
            className={cn('cursor-text rounded text-left', FOCUS_RING_CLASS)}
          >
            {pool.name}
          </button>
        )
      }
      description={healthSummaryNode}
      actions={
        !renaming ? (
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setRenameDraft(pool.name)
                setRenameError(null)
                setRenaming(true)
              }}
            >
              <Edit size={12} />
              重命名
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              aria-label={`删除路由池 ${pool.name}`}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => onRequestDelete(pool)}
            >
              <Trash2 size={12} />
              删除
            </Button>
          </div>
        ) : null
      }
    >
      <span className="sr-only" aria-live="polite">
        {liveAnnouncement}
      </span>
      <SettingsCard>
        {summary.cooling > 0 ? (
          <div
            data-testid={`pool-cooling-banner-${pool.id}`}
            className="flex items-center justify-between gap-2 border-b-[0.5px] border-warning/25 bg-warning/[0.07] px-3 py-1.5 text-xs"
          >
            <span className="inline-flex items-center gap-1.5 tabular-nums text-secondary-foreground">
              <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              {summary.cooling} 个槽位冷却中（全局共享）
            </span>
            <button
              type="button"
              disabled={busy}
              data-testid={`pool-resume-all-${pool.id}`}
              onClick={() => void resumeAllCooling()}
              className={cn(
                'shrink-0 rounded text-xs font-medium text-warning transition-colors duration-150 hover:underline disabled:opacity-50',
                FOCUS_RING_CLASS
              )}
            >
              全部立即恢复
            </button>
          </div>
        ) : null}

        {slots.length === 0 ? (
          <p className="px-3 py-5 text-center text-xs text-muted-foreground">
            还没有槽位，按优先级从高到低添加账户与模型。
          </p>
        ) : (
          <div className="flex flex-col divide-y-[0.5px] divide-border/70">
            {slots.map((health) => {
              const slot = health.slot
              const account = resolvePoolAccountChoice(choices, slot.accountId)
              const accountLabel = account?.label ?? slot.accountId
              const modelLabel =
                account?.models.find((model) => model.id === slot.modelId)?.label ?? slot.modelId
              const agentConfig = agentConfigs.find((cfg) => cfg.id === slot.agentId)
              const cooldownRow = blockingCooldownForAccount(
                slot.accountId,
                cooldowns,
                nowMs,
                accountAvailability
              )
              const isPrimaryActive = health.index === firstAvailableIndex
              const isDimmed =
                health.availability === 'paused' || health.availability === 'disabled'
              const isDragging = dragIndex === health.index
              const showDropLine =
                dropTargetIndex === health.index && dragIndex !== null && dragIndex !== health.index

              return (
                // biome-ignore lint/a11y/noStaticElementInteractions: drag-and-drop reorders slots; RowMenu up/down buttons are the keyboard path
                <div
                  key={slot.id}
                  draggable={!busy}
                  data-testid={`pool-slot-row-${pool.id}-${health.index}`}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = 'move'
                    setDragIndex(health.index)
                  }}
                  onDragOver={(event) => {
                    event.preventDefault()
                    if (dropTargetIndex !== health.index) setDropTargetIndex(health.index)
                  }}
                  onDragLeave={() => {
                    if (dropTargetIndex === health.index) setDropTargetIndex(null)
                  }}
                  onDrop={(event) => {
                    event.preventDefault()
                    const source = dragIndex
                    setDragIndex(null)
                    setDropTargetIndex(null)
                    if (source !== null && source !== health.index) {
                      moveSlot(source, health.index)
                    }
                  }}
                  onDragEnd={() => {
                    setDragIndex(null)
                    setDropTargetIndex(null)
                  }}
                  className={cn(
                    'relative flex min-h-12 items-center gap-2.5 px-3 py-2 transition-colors duration-150 ease-out hover:bg-foreground/[0.03]',
                    isDragging && 'bg-popover shadow-control ring-1 ring-foreground/[0.12]'
                  )}
                >
                  {showDropLine ? (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-x-2 top-0 h-[2px] rounded-full bg-primary-fill"
                    />
                  ) : null}

                  <span
                    aria-hidden="true"
                    title="拖拽调整优先级"
                    className="inline-flex shrink-0 cursor-grab items-center text-muted-foreground/60 hover:text-foreground active:cursor-grabbing"
                  >
                    <GripVertical size={14} />
                  </span>

                  <span
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-2xs font-medium tabular-nums',
                      isPrimaryActive
                        ? 'bg-foreground/12 text-foreground'
                        : 'bg-foreground/[0.06] text-secondary-foreground'
                    )}
                  >
                    {health.index + 1}
                  </span>

                  <div className={cn('min-w-0 flex-1 space-y-0.5', isDimmed && 'opacity-65')}>
                    <div
                      className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground"
                      title={`${accountLabel} · ${modelLabel}`}
                    >
                      <AgentGlyph
                        templateId={agentConfig?.templateId ?? slot.agentId}
                        icon={agentConfig?.icon}
                        size={14}
                      />
                      <span className="truncate text-muted-foreground">{accountLabel}</span>
                      <span className="shrink-0 text-muted-foreground/60">·</span>
                      <span className="min-w-0 truncate text-foreground">{modelLabel}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span>{slot.thinkingLevel ? `思考：${slot.thinkingLevel}` : '模型默认'}</span>
                      <span className="text-border">·</span>
                      {health.availability === 'available' ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-success"
                            aria-hidden="true"
                          />
                          <span>可用</span>
                        </span>
                      ) : health.availability === 'cooldown' ? (
                        <span
                          className="inline-flex items-center gap-1.5"
                          title={cooldownRow?.reason ?? '冷却中'}
                        >
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-warning"
                            aria-hidden="true"
                          />
                          <span className="tabular-nums text-warning">
                            冷却中 · 剩余 {formatCountdown(health.untilTs, nowMs)}
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            data-testid={`pool-slot-resume-${pool.id}-${health.index}`}
                            onClick={() =>
                              void resumePoolCooldown(
                                blockingCooldownForAccount(
                                  slot.accountId,
                                  cooldowns,
                                  nowMs,
                                  accountAvailability
                                )?.accountKey ?? slot.accountId
                              )
                            }
                            className={cn(
                              'h-5 rounded bg-warning/10 px-1.5 text-2xs font-medium text-warning transition-colors duration-150 hover:bg-warning/20 disabled:opacity-50',
                              FOCUS_RING_CLASS
                            )}
                          >
                            立即恢复
                          </button>
                        </span>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1.5"
                          title={health.unavailableReason}
                        >
                          <span
                            className="size-1.5 shrink-0 rounded-full bg-muted-foreground/45"
                            aria-hidden="true"
                          />
                          <span>
                            {health.label}
                            {health.unavailableReason ? ` · ${health.unavailableReason}` : ''}
                          </span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={slot.requireConfirm}
                      data-testid={`pool-slot-confirm-${pool.id}-${health.index}`}
                      title={
                        health.index === 0
                          ? '仅在从此槽位被切入时触发确认'
                          : '自动熔断切入此槽位前请求确认'
                      }
                      onClick={() =>
                        toggleSlotField(health.index, { requireConfirm: !slot.requireConfirm })
                      }
                      className={cn(
                        'inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs transition-colors duration-150 ease-out disabled:opacity-50',
                        FOCUS_RING_CLASS,
                        slot.requireConfirm
                          ? 'bg-warning/12 text-warning ring-1 ring-warning/30'
                          : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground'
                      )}
                    >
                      <ShieldAlert size={13} aria-hidden="true" />
                      <span className="hidden @md:inline">切前确认</span>
                    </button>

                    <Switch
                      size="sm"
                      checked={slot.enabled}
                      disabled={busy}
                      aria-label={`槽位 ${health.index + 1} 启用`}
                      onCheckedChange={(checked) =>
                        toggleSlotField(health.index, { enabled: checked })
                      }
                    />

                    <RowMenu label={`槽位 ${health.index + 1} 操作`}>
                      <DropdownMenuItem onSelect={() => onOpenSlotDialog(pool, slot, health.index)}>
                        <Edit size={13} />
                        编辑槽位
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={health.index === 0}
                        onSelect={() => moveSlot(health.index, health.index - 1)}
                      >
                        <ArrowUp size={13} />
                        上移
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={health.index === slots.length - 1}
                        onSelect={() => moveSlot(health.index, health.index + 1)}
                      >
                        <ArrowDown size={13} />
                        下移
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        className="text-destructive focus:text-destructive"
                        onSelect={() => removeSlot(health.index)}
                      >
                        <Trash2 size={13} />
                        移除槽位
                      </DropdownMenuItem>
                    </RowMenu>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        <button
          type="button"
          disabled={busy}
          data-testid={`pool-add-slot-${pool.id}`}
          onClick={() => onOpenSlotDialog(pool, null, pool.entries.length)}
          className={cn(
            'flex h-9 w-full items-center justify-center gap-1.5 border-t-[0.5px] border-border text-xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.03] hover:text-foreground disabled:opacity-50',
            FOCUS_RING_CLASS
          )}
        >
          <Plus size={13} aria-hidden="true" />
          添加槽位
        </button>
      </SettingsCard>
    </SettingsGroup>
  )
}

/**
 * Settings → 路由池: built-in 自动路由, custom pools with split-group slot
 * orchestration, modal slot editor, delete confirmation, and shared cooldowns.
 */
export function ModelPoolsSettings(): React.JSX.Element {
  const pools = useModelPoolsStore((state) => state.pools)
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const loaded = useModelPoolsStore((state) => state.loaded)
  const refresh = useModelPoolsStore((state) => state.refresh)
  const savePool = useModelPoolsStore((state) => state.savePool)
  const removePool = useModelPoolsStore((state) => state.removePool)
  const bots = useBotWorkspaceStore((state) => state.bots)
  const choices = usePoolAccountChoices()

  const [createOpen, setCreateOpen] = useState(false)
  const [createName, setCreateName] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const [deleteTarget, setDeleteTarget] = useState<ModelPool | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [slotDialog, setSlotDialog] = useState<{
    pool: ModelPool
    slot: ModelPoolSlot | null
    index: number
  } | null>(null)
  const [savingSlot, setSavingSlot] = useState(false)

  useEffect(() => {
    void refresh()
  }, [refresh])

  const poolsCustom = useMemo(() => customPools(pools), [pools])
  const hasAnyCooling = useMemo(
    () => Object.values(cooldowns).some((row) => row.status === 'cooldown'),
    [cooldowns]
  )
  const nowMs = useCooldownTicker(hasAnyCooling)

  const handleCreatePool = async (): Promise<void> => {
    const error = validatePoolName(createName, pools)
    if (error) {
      setCreateError(error)
      return
    }
    setCreating(true)
    const outcome = await savePool({
      name: createName.trim(),
      entries: [],
      retryPolicy: { ...DEFAULT_RETRY_POLICY }
    })
    setCreating(false)
    if (outcome.ok) {
      toast.success('路由池已创建')
      setCreateOpen(false)
      setCreateName('')
      setCreateError(null)
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget) return
    setDeleting(true)
    const outcome = await removePool(deleteTarget.id)
    setDeleting(false)
    if (outcome.ok) {
      toast.success(`已删除路由池「${deleteTarget.name}」`)
      setDeleteTarget(null)
    }
  }

  const handleSaveSlot = async (slot: ModelPoolSlot): Promise<void> => {
    if (!slotDialog) return
    const targetPool = pools.find((item) => item.id === slotDialog.pool.id) ?? slotDialog.pool
    const nextEntries = slotDialog.slot
      ? targetPool.entries.map((item, i) => (i === slotDialog.index ? slot : item))
      : [...targetPool.entries, slot]
    setSavingSlot(true)
    const outcome = await savePool({
      id: targetPool.id,
      name: targetPool.name,
      entries: nextEntries,
      retryPolicy: targetPool.retryPolicy ?? { ...DEFAULT_RETRY_POLICY }
    })
    setSavingSlot(false)
    if (outcome.ok) {
      toast.success(slotDialog.slot ? '槽位已更新' : '槽位已添加')
      setSlotDialog(null)
    }
  }

  const boundBotCount = deleteTarget
    ? bots.filter((bot) => bot.engineBinding.poolId === deleteTarget.id).length
    : 0

  return (
    <SettingsSection id="model-pools">
      <div className="flex items-center justify-end">
        <Button
          type="button"
          size="sm"
          variant="default"
          data-testid="pool-new"
          onClick={() => {
            setCreateName('')
            setCreateError(null)
            setCreateOpen(true)
          }}
        >
          <Plus size={14} />
          新建路由池
        </Button>
      </div>

      {/* Built-in 自动路由 */}
      <SettingsGroup
        data-testid="pool-card-auto"
        title="自动路由"
        meta={
          <span className="rounded-sm bg-foreground/[0.06] px-1.5 py-0.5 text-2xs text-muted-foreground">
            系统内置
          </span>
        }
        description="默认策略，不可删除或改名。"
      >
        <SettingsCard>
          <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-xs">
            <p className="min-w-0 flex-1 leading-relaxed text-muted-foreground">
              展示全部已激活账户与模型，默认不自动跨渠道切换；撞限流时仅报错并提示手动热切。
            </p>
            <div className="flex shrink-0 items-center gap-3">
              <span
                data-testid="pool-auto-available-count"
                className="text-xs tabular-nums text-muted-foreground"
              >
                当前可用 {choices.length} 个账户
              </span>
              <button
                type="button"
                data-testid="pool-manage-accounts"
                onClick={() => useSettingsModalStore.getState().setAppPage('provider')}
                className={cn(
                  'inline-flex items-center gap-1 rounded text-xs font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                管理账户
                <ExternalLink size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
        </SettingsCard>
      </SettingsGroup>

      {/* Custom pools */}
      {!loaded ? (
        <SettingsCard>
          <p className="px-3 py-4 text-xs text-muted-foreground">正在加载路由池…</p>
        </SettingsCard>
      ) : poolsCustom.length === 0 ? (
        <SettingsEmptyState
          icon={<Layers size={20} />}
          title="尚未创建自定义路由池"
          description="将多个账户按优先级排成梯队，遇到 429 限流时自动切流并全局共享冷却。"
          action={
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => {
                setCreateName('')
                setCreateError(null)
                setCreateOpen(true)
              }}
            >
              <Plus size={14} />
              新建路由池
            </Button>
          }
        />
      ) : (
        poolsCustom.map((pool) => (
          <CustomPoolSection
            key={pool.id}
            pool={pool}
            allPools={pools}
            choices={choices}
            nowMs={nowMs}
            onRequestDelete={setDeleteTarget}
            onOpenSlotDialog={(targetPool, slot, index) =>
              setSlotDialog({ pool: targetPool, slot, index })
            }
          />
        ))
      )}

      {/* Shared Cooldown Table */}
      <SettingsGroup
        title="共享冷却与暂停"
        description="限流、额度耗尽或手动暂停会写入全局冷却表；恢复后所有窗口与路由池立即重新可用。"
      >
        <SettingsCard>
          <CooldownPanel />
        </SettingsCard>
      </SettingsGroup>

      {/* Create Pool Dialog */}
      <Dialog open={createOpen} onOpenChange={(next) => !next && !creating && setCreateOpen(false)}>
        <DialogContent className="max-w-md" data-testid="pool-editor">
          <DialogHeader>
            <DialogTitle>新建路由池</DialogTitle>
            <DialogDescription>
              为路由池起一个业务名称（如「主力开发池」），创建后即可添加优先级槽位。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="pool-create-name" className="text-xs">
              路由池名称
            </Label>
            <Input
              id="pool-create-name"
              value={createName}
              maxLength={MAX_POOL_NAME_LENGTH}
              disabled={creating}
              autoFocus
              placeholder="例如：主力开发池"
              className="h-9"
              onChange={(event) => {
                setCreateName(event.target.value)
                setCreateError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleCreatePool()
                }
              }}
            />
            {createError ? <p className="text-xs text-destructive">{createError}</p> : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={creating}
              onClick={() => setCreateOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={creating}
              data-testid="pool-editor-save"
              onClick={() => void handleCreatePool()}
            >
              {creating ? '创建中…' : '创建路由池'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add / Edit Slot Dialog */}
      <SlotEditorDialog
        open={slotDialog !== null}
        slot={slotDialog?.slot ?? null}
        slotIndex={slotDialog?.index ?? 0}
        choices={choices}
        busy={savingSlot}
        onClose={() => setSlotDialog(null)}
        onSave={handleSaveSlot}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmDialog
        isOpen={deleteTarget !== null}
        variant="danger"
        title={deleteTarget ? `删除路由池「${deleteTarget.name}」？` : '删除路由池'}
        message={
          boundBotCount > 0
            ? `${boundBotCount} 个 Bot 将自动回退为「自动路由」，已有历史会话不受影响。`
            : '删除后，绑定该池的 Bot 将自动回退为「自动路由」，已有历史会话不受影响。'
        }
        confirmLabel="删除路由池"
        cancelLabel="取消"
        isLoading={deleting}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => !deleting && setDeleteTarget(null)}
      />
    </SettingsSection>
  )
}
