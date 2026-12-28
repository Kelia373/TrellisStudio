import type { ClaudeUsageWindow } from '@shared/types/claude-accounts.types'
import type { CommandCodeUsageWindow } from '@shared/types/commandcode-accounts.types'
import { planLabel } from '@/lib/claude-usage-format'

export { planLabel }

export function commandCodeWindowLabel(_window: CommandCodeUsageWindow): string {
  return 'Credits'
}

/** Shape the shared usage bar accepts. */
export function commandCodeBarWindow(window: CommandCodeUsageWindow): ClaudeUsageWindow {
  return {
    kind: window.kind,
    group: null,
    scope: null,
    percent: window.percent,
    resetsAt: window.resetsAt,
    severity: null
  }
}
