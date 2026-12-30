import { useState } from 'react'
import { toast } from 'sonner'
import { Plus } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { ModelPool, ModelPoolSlot } from '@/lib/model-pools-api'
import { DEFAULT_RETRY_POLICY, useModelPoolsStore } from '@/stores/model-pools-store'
import { type PoolAccountChoice, usePoolAccountChoices } from './pool-choices'
import { SlotEditorRow } from './SlotEditorRow'

export interface PoolEditorProps {
  pool: ModelPool | null
  onDone: () => void
}

let slotSequence = 0

function newSlot(choices: readonly PoolAccountChoice[]): ModelPoolSlot {
  const first = choices[0]
  slotSequence += 1
  return {
    id: `slot_draft_${Date.now()}_${slotSequence}`,
    accountId: first?.key ?? '',
    agentId: first?.agentId ?? '',
    modelId: first?.models[0]?.id ?? '',
    thinkingLevel: first?.defaultThinking ?? null,
    enabled: true,
    requireConfirm: false
  }
}

export function PoolEditor({ pool, onDone }: PoolEditorProps): React.JSX.Element {
  const choices = usePoolAccountChoices()
  const savePool = useModelPoolsStore((state) => state.savePool)
  const [name, setName] = useState(pool?.name ?? '')
  const [entries, setEntries] = useState<ModelPoolSlot[]>(() =>
    pool ? pool.entries.map((slot) => ({ ...slot })) : []
  )
  const [busy, setBusy] = useState(false)
  const [dragIndex, setDragIndex] = useState<number | null>(null)

  const updateSlot = (index: number, next: ModelPoolSlot): void => {
    setEntries((current) => current.map((slot, i) => (i === index ? next : slot)))
  }

  const moveSlot = (index: number, direction: -1 | 1): void => {
    setEntries((current) => {
      const target = index + direction
      if (target < 0 || target >= current.length) return current
      const next = [...current]
      const [moved] = next.splice(index, 1)
      if (!moved) return current
      next.splice(target, 0, moved)
      return next
    })
  }

  const handleDrop = (targetIndex: number): void => {
    if (dragIndex === null || dragIndex === targetIndex) return
    setEntries((current) => {
      const next = [...current]
      const [moved] = next.splice(dragIndex, 1)
      if (!moved) return current
      next.splice(targetIndex, 0, moved)
      return next
    })
    setDragIndex(null)
  }

  const handleAdd = (): void => {
    setEntries((current) => [...current, newSlot(choices)])
  }

  const handleSave = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error('请填写路由池名称')
      return
    }
    setBusy(true)
    const outcome = await savePool({
      ...(pool ? { id: pool.id } : {}),
      name: trimmed,
      entries,
      retryPolicy: pool?.retryPolicy ?? { ...DEFAULT_RETRY_POLICY }
    })
    setBusy(false)
    if (outcome.ok) {
      toast.success(pool ? '路由池已更新' : '路由池已创建')
      onDone()
    }
  }

  return (
    <div
      data-testid="pool-editor"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor="pool-editor-name" className="text-xs font-medium text-foreground">
          路由池名称
        </label>
        <Input
          id="pool-editor-name"
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          placeholder="例如：主力通道"
          className="h-8 text-xs"
        />
      </div>

      {entries.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          还没有槽位。按优先级从高到低添加账户与模型。
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {entries.map((slot, index) => (
            <SlotEditorRow
              key={slot.id}
              slot={slot}
              index={index}
              total={entries.length}
              disabled={busy}
              choices={choices}
              onChange={(next) => updateSlot(index, next)}
              onMove={(direction) => moveSlot(index, direction)}
              onRemove={() => setEntries((current) => current.filter((_, i) => i !== index))}
              onDragStart={() => setDragIndex(index)}
              onDrop={() => handleDrop(index)}
            />
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={handleAdd}>
          <Plus />
          添加槽位
        </Button>
        <div className="flex items-center gap-2">
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onDone}>
            取消
          </Button>
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={busy}
            data-testid="pool-editor-save"
            onClick={() => void handleSave()}
          >
            {pool ? '保存路由池' : '创建路由池'}
          </Button>
        </div>
      </div>
    </div>
  )
}
