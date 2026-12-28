/**
 * Shared confirmation dialog for every "Restart main chat" entry. Restarting
 * ends the current main chat and opens a fresh home draft; the old conversation
 * stays in the bot's history instead of being removed.
 */

import { ConfirmDialog } from '@/components/ConfirmDialog'

export interface RestartMainChatDialogProps {
  open: boolean
  /** Bot display name, when known, to name the chat being restarted. */
  botName?: string | null
  onCancel: () => void
  onConfirm: () => void
}

export function RestartMainChatDialog({
  open,
  botName,
  onCancel,
  onConfirm
}: RestartMainChatDialogProps): React.JSX.Element {
  const subject = botName?.trim() ? `「${botName.trim()}」的` : ''
  return (
    <ConfirmDialog
      isOpen={open}
      title="重新开始主聊天"
      message={`将结束${subject}当前主聊天并开启新的主聊天。旧对话会保留在历史记录中。`}
      confirmLabel="确认重新开始"
      cancelLabel="取消"
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  )
}
