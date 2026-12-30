import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import type { ModelPoolSlot } from '@/lib/model-pools-api'
import {
  type PoolAccountChoice,
  resolvePoolAccountChoice,
  withCurrentAccountChoice
} from './pool-choices'

export interface SlotEditorDialogProps {
  open: boolean
  slot: ModelPoolSlot | null
  slotIndex: number
  choices: readonly PoolAccountChoice[]
  busy?: boolean
  onClose: () => void
  onSave: (slot: ModelPoolSlot) => void | Promise<void>
}

let draftSeq = 0

function createInitialSlot(choices: readonly PoolAccountChoice[]): ModelPoolSlot {
  const first = choices.find((choice) => !choice.unavailableReason)
  draftSeq += 1
  return {
    id: `slot_${Date.now()}_${draftSeq}`,
    accountId: first?.key ?? '',
    agentId: first?.agentId ?? '',
    modelId: first?.models[0]?.id ?? '',
    thinkingLevel: first?.defaultThinking ?? null,
    enabled: true,
    requireConfirm: false
  }
}

function normalizeSlot(slot: ModelPoolSlot, choices: readonly PoolAccountChoice[]): ModelPoolSlot {
  const match = resolvePoolAccountChoice(choices, slot.accountId)
  if (!match || match.key === slot.accountId) return { ...slot }
  return { ...slot, accountId: match.key }
}

export function SlotEditorDialog({
  open,
  slot,
  slotIndex,
  choices,
  busy = false,
  onClose,
  onSave
}: SlotEditorDialogProps): React.JSX.Element {
  const [draft, setDraft] = useState<ModelPoolSlot>(() =>
    slot ? normalizeSlot(slot, choices) : createInitialSlot(choices)
  )

  useEffect(() => {
    if (!open) return
    setDraft(slot ? normalizeSlot(slot, choices) : createInitialSlot(choices))
  }, [open, slot, choices])

  const accountChoices = withCurrentAccountChoice(choices, draft)
  const account = resolvePoolAccountChoice(accountChoices, draft.accountId)
  const unavailableReason = account?.unavailableReason ?? null
  const models = account?.models ?? []
  const thinkingLevels = account?.thinkingLevels ?? []
  const currentModelMissing =
    Boolean(draft.modelId) && !models.some((model) => model.id === draft.modelId)
  const currentThinkingMissing =
    Boolean(draft.thinkingLevel) && !thinkingLevels.includes(draft.thinkingLevel ?? '')

  const handleAccountChange = (key: string): void => {
    const next = resolvePoolAccountChoice(accountChoices, key)
    if (!next || next.unavailableReason) return
    setDraft((prev) => ({
      ...prev,
      accountId: next.key,
      agentId: next.agentId,
      // Never carry the previous account's model into an account that does
      // not offer it (notably an account with no models at all).
      modelId: next.models[0]?.id ?? '',
      thinkingLevel: next.defaultThinking ?? null
    }))
  }

  const modelMatchesAccount =
    Boolean(draft.modelId.trim()) && models.some((model) => model.id === draft.modelId)
  const thinkingMatchesAccount =
    !draft.thinkingLevel ||
    thinkingLevels.length === 0 ||
    thinkingLevels.includes(draft.thinkingLevel)
  const canSave =
    Boolean(draft.accountId.trim()) &&
    modelMatchesAccount &&
    thinkingMatchesAccount &&
    !unavailableReason &&
    !busy

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-w-md" data-testid="slot-editor-dialog">
        <DialogHeader>
          <DialogTitle>{slot ? '编辑槽位' : '添加槽位'}</DialogTitle>
          <DialogDescription>
            选择账户与默认模型；同一账户可重复添加以绑定不同模型。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="slot-dialog-account" className="text-xs">
              账户
            </Label>
            <Select
              value={account?.key ?? draft.accountId}
              disabled={busy || accountChoices.length === 0}
              onValueChange={handleAccountChange}
            >
              <SelectTrigger
                id="slot-dialog-account"
                data-testid="slot-dialog-account"
                className="h-9 text-sm"
              >
                <SelectValue placeholder="选择已激活账户" />
              </SelectTrigger>
              <SelectContent>
                {accountChoices.map((choice) => (
                  <SelectItem
                    key={choice.key}
                    value={choice.key}
                    disabled={Boolean(choice.unavailableReason)}
                  >
                    {choice.label}
                    {choice.unavailableReason ? ' (不可用)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {unavailableReason ? (
              <p
                data-testid="slot-dialog-account-unavailable"
                className="text-xs leading-relaxed text-warning"
              >
                此历史槽位的账号当前不可用：{unavailableReason}。请改选可用账号后再保存。
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="slot-dialog-model" className="text-xs">
              默认模型
            </Label>
            <Select
              value={draft.modelId}
              disabled={busy || (models.length === 0 && !currentModelMissing)}
              onValueChange={(value) => setDraft((prev) => ({ ...prev, modelId: value }))}
            >
              <SelectTrigger
                id="slot-dialog-model"
                data-testid="slot-dialog-model"
                className="h-9 text-sm"
              >
                <SelectValue placeholder="选择默认模型" />
              </SelectTrigger>
              <SelectContent>
                {currentModelMissing ? (
                  <SelectItem value={draft.modelId}>{draft.modelId}</SelectItem>
                ) : null}
                {models.map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    {model.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="slot-dialog-thinking" className="text-xs">
              默认思考档位
            </Label>
            {thinkingLevels.length === 0 && !currentThinkingMissing ? (
              <p className="rounded-lg border-[0.5px] border-border bg-foreground/[0.02] px-3 py-2 text-xs text-muted-foreground">
                该模型无独立思考档
              </p>
            ) : (
              <Select
                value={draft.thinkingLevel ?? '__default__'}
                disabled={busy}
                onValueChange={(value) =>
                  setDraft((prev) => ({
                    ...prev,
                    thinkingLevel: value === '__default__' ? null : value
                  }))
                }
              >
                <SelectTrigger
                  id="slot-dialog-thinking"
                  data-testid="slot-dialog-thinking"
                  className="h-9 text-sm"
                >
                  <SelectValue placeholder="模型默认" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="__default__">模型默认</SelectItem>
                  {currentThinkingMissing ? (
                    <SelectItem value={draft.thinkingLevel ?? ''}>{draft.thinkingLevel}</SelectItem>
                  ) : null}
                  {thinkingLevels.map((level) => (
                    <SelectItem key={level} value={level}>
                      {level}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <div className="flex items-start justify-between gap-3 rounded-lg border-[0.5px] border-border bg-foreground/[0.02] px-3 py-2.5">
            <div className="min-w-0 flex-1 space-y-0.5">
              <Label htmlFor="slot-dialog-confirm" className="text-xs font-medium text-foreground">
                切前需确认
              </Label>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {slotIndex === 0
                  ? '仅在从此槽位被切入时触发确认；自动熔断切入前将在输入框上方请求你的确认。'
                  : '自动熔断切入此槽位前，将在输入框上方请求你的确认，防止误耗昂贵兜底额度。'}
              </p>
            </div>
            <Switch
              id="slot-dialog-confirm"
              size="sm"
              checked={draft.requireConfirm}
              disabled={busy}
              onCheckedChange={(checked) =>
                setDraft((prev) => ({ ...prev, requireConfirm: checked }))
              }
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!canSave}
            data-testid="slot-dialog-save"
            onClick={() => void onSave(draft)}
          >
            {busy ? '保存中…' : '保存槽位'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
