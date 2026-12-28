import { LoaderCircle, RefreshCw } from '@/components/icons'
import { cn } from '@/lib/utils'

/**
 * The model selector's agent-strip refresh control: asks the current agent for
 * a fresh model list. Disabled and marked busy while a refresh is in flight so
 * repeated clicks cannot start a second fetch.
 */
export function RefreshModelsButton({
  agentName,
  busy,
  disabled,
  touch = false,
  onClick,
  testId = 'agent-model-refresh',
  className
}: {
  agentName: string
  busy: boolean
  disabled: boolean
  touch?: boolean
  onClick: () => void
  testId?: string
  className?: string
}): React.JSX.Element {
  const title = busy ? `Refreshing ${agentName} models…` : `Refresh ${agentName} models`
  return (
    <button
      type="button"
      aria-label="Refresh models"
      title={title}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        'relative flex shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out',
        'hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-focus-ring',
        'disabled:cursor-not-allowed disabled:opacity-60',
        touch ? 'h-11 w-11' : 'h-7 w-7',
        className
      )}
    >
      {busy ? (
        <LoaderCircle
          size={touch ? 16 : 14}
          aria-hidden="true"
          className="animate-spin motion-reduce:animate-none"
        />
      ) : (
        <RefreshCw size={touch ? 16 : 14} aria-hidden="true" />
      )}
    </button>
  )
}
