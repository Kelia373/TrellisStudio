import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'

export function formatProviderUsageChecked(checkedAt: number, now = Date.now()): string {
  const at = new Date(checkedAt)
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (at.toDateString() === new Date(now).toDateString()) return `Checked ${time}`
  const day = at.toLocaleDateString([], { month: 'short', day: 'numeric' })
  return `Checked ${day}, ${time}`
}

interface ProviderUsageCheckProps {
  accountName: string
  /** Why usage could not be read, or the agent's lines the meters cannot show. */
  message?: string | null
  /** Epoch ms of the last read; `0`/absent hides the checked timestamp. */
  checkedAt?: number | null
  checking: boolean
  canCheck: boolean
  onCheck: () => void
}

/**
 * The manual "Check usage" row action and its last-checked time. Shared by
 * account cards so the button shape, spinner and timestamp layout match.
 */
export function ProviderUsageCheck({
  accountName,
  message,
  checkedAt,
  checking,
  canCheck,
  onCheck
}: ProviderUsageCheckProps): React.JSX.Element | null {
  const hasChecked = typeof checkedAt === 'number' && checkedAt > 0
  if (!canCheck && !message && !hasChecked) return null
  return (
    <div className="mt-1 flex flex-col gap-1.5">
      {message && <p className="whitespace-pre-line text-2xs text-muted-foreground">{message}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {canCheck && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={checking}
            onClick={onCheck}
            aria-label={`Check usage of ${accountName}`}
            className="pointer-coarse:h-11 pointer-coarse:px-3"
          >
            Check usage
          </Button>
        )}
        <span
          className="flex items-center gap-1.5 text-2xs text-muted-foreground"
          aria-live="polite"
        >
          {checking ? (
            <>
              <Spinner size={11} decorative />
              Reading usage…
            </>
          ) : hasChecked ? (
            formatProviderUsageChecked(checkedAt)
          ) : null}
        </span>
      </div>
    </div>
  )
}
