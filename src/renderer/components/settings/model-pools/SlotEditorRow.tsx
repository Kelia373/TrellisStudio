import { ArrowDown, ArrowUp, GripVertical, Trash2 } from '@/components/icons'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import type { ModelPoolSlot } from '@/lib/model-pools-api'
import { cn } from '@/lib/utils'
import { type PoolAccountChoice, withCurrentAccountChoice } from './pool-choices'

export interface SlotEditorRowProps {
  slot: ModelPoolSlot
  index: number
  total: number
  disabled?: boolean
  choices: readonly PoolAccountChoice[]
  onChange: (next: ModelPoolSlot) => void
  onMove: (direction: -1 | 1) => void
  onRemove: () => void
  onDragStart: () => void
  onDrop: () => void
}

export function SlotEditorRow({
  slot,
  index,
  total,
  disabled = false,
  choices,
  onChange,
  onMove,
  onRemove,
  onDragStart,
  onDrop
}: SlotEditorRowProps): React.JSX.Element {
  const accountChoices = withCurrentAccountChoice(choices, slot)
  const account = accountChoices.find((choice) => choice.key === slot.accountId) ?? null
  const models = account?.models ?? []
  const thinkingLevels = account?.thinkingLevels ?? []
  const currentModelMissing =
    Boolean(slot.modelId) && !models.some((model) => model.id === slot.modelId)
  const currentThinkingMissing =
    Boolean(slot.thinkingLevel) && !thinkingLevels.includes(slot.thinkingLevel ?? '')

  const pickAccount = (key: string): void => {
    const next = accountChoices.find((choice) => choice.key === key)
    if (!next) return
    const firstModel = next.models[0]?.id ?? ''
    onChange({
      ...slot,
      accountId: next.key,
      agentId: next.agentId,
      modelId: firstModel || slot.modelId,
      thinkingLevel: next.defaultThinking ?? null
    })
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drag-and-drop reorders slots; the up/down buttons are the accessible path
    <div
      draggable={!disabled}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move'
        onDragStart()
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        onDrop()
      }}
      data-testid={`pool-slot-row-${index}`}
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-border bg-card p-2.5',
        !slot.enabled && 'opacity-70'
      )}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className="inline-flex size-6 shrink-0 cursor-grab items-center justify-center text-muted-foreground/70"
          title="拖拽调整优先级"
        >
          <GripVertical size={13} />
        </span>
        <span
          className={cn(
            'inline-flex size-5 shrink-0 items-center justify-center rounded-full text-2xs font-medium',
            slot.requireConfirm
              ? 'bg-warning/15 text-warning'
              : 'bg-foreground/[0.06] text-muted-foreground'
          )}
        >
          {index + 1}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {account?.label ?? '选择账户'}
        </span>
        <button
          type="button"
          aria-label="上移"
          disabled={disabled || index === 0}
          onClick={() => onMove(-1)}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-40"
        >
          <ArrowUp size={12} />
        </button>
        <button
          type="button"
          aria-label="下移"
          disabled={disabled || index === total - 1}
          onClick={() => onMove(1)}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-40"
        >
          <ArrowDown size={12} />
        </button>
        <button
          type="button"
          aria-label="移除槽位"
          disabled={disabled}
          onClick={onRemove}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
        >
          <Trash2 size={12} />
        </button>
      </div>

      <div className="grid grid-cols-1 gap-2 @[36rem]/settings:grid-cols-3">
        <div className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">账户</span>
          <Select
            value={slot.accountId}
            disabled={disabled}
            onValueChange={(value) => pickAccount(value)}
          >
            <SelectTrigger
              aria-label={`槽位 ${index + 1} 账户`}
              data-testid={`pool-slot-account-${index}`}
              className="h-8 text-xs"
            >
              <SelectValue placeholder="选择账户" />
            </SelectTrigger>
            <SelectContent>
              {accountChoices.map((choice) => (
                <SelectItem key={choice.key} value={choice.key}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">模型</span>
          <Select
            value={slot.modelId}
            disabled={disabled}
            onValueChange={(value) => onChange({ ...slot, modelId: value })}
          >
            <SelectTrigger
              aria-label={`槽位 ${index + 1} 模型`}
              data-testid={`pool-slot-model-${index}`}
              className="h-8 text-xs"
            >
              <SelectValue placeholder="选择模型" />
            </SelectTrigger>
            <SelectContent>
              {currentModelMissing ? (
                <SelectItem value={slot.modelId}>{slot.modelId}</SelectItem>
              ) : null}
              {models.map((model) => (
                <SelectItem key={model.id} value={model.id}>
                  {model.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-2xs text-muted-foreground">默认思考档</span>
          <Select
            value={slot.thinkingLevel ?? '__default__'}
            disabled={disabled}
            onValueChange={(value) =>
              onChange({ ...slot, thinkingLevel: value === '__default__' ? null : value })
            }
          >
            <SelectTrigger
              aria-label={`槽位 ${index + 1} 思考档`}
              data-testid={`pool-slot-thinking-${index}`}
              className="h-8 text-xs"
            >
              <SelectValue placeholder="模型默认" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__default__">模型默认</SelectItem>
              {currentThinkingMissing ? (
                <SelectItem value={slot.thinkingLevel ?? ''}>{slot.thinkingLevel}</SelectItem>
              ) : null}
              {thinkingLevels.map((level) => (
                <SelectItem key={level} value={level}>
                  {level}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-4">
        <span className="inline-flex items-center gap-2 text-2xs text-secondary-foreground">
          <Switch
            size="sm"
            checked={slot.enabled}
            disabled={disabled}
            onCheckedChange={(checked) => onChange({ ...slot, enabled: checked })}
            aria-label={`槽位 ${index + 1} 启用`}
          />
          启用
        </span>
        <span className="inline-flex items-center gap-2 text-2xs text-secondary-foreground">
          <Switch
            size="sm"
            checked={slot.requireConfirm}
            disabled={disabled}
            onCheckedChange={(checked) => onChange({ ...slot, requireConfirm: checked })}
            aria-label={`槽位 ${index + 1} 切前确认`}
          />
          切前确认
        </span>
      </div>
    </div>
  )
}
