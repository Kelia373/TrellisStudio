import { useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { useWorkspaceStore } from '@/stores/workspace-store'
import { returnToHomeOrigin, useHomeNavigation } from './home-navigation'

/** Small banner in the target workspace offering a one-click return to the origin Home todo. */
export function HomeOriginReturnBanner(): React.JSX.Element | null {
  const origin = useHomeNavigation((state) => state.origin)
  const activeWorkspaceId = useWorkspaceStore((state) => state.activeProjectId)

  useEffect(() => {
    if (origin && activeWorkspaceId === origin.workspaceId) {
      useHomeNavigation.getState().clearOrigin()
    }
  }, [origin, activeWorkspaceId])

  if (!origin || activeWorkspaceId === origin.workspaceId) return null

  return (
    <div
      data-testid="home-origin-return"
      className="flex shrink-0 items-center gap-2 border-b-[0.5px] border-border bg-muted/30 px-3 py-1.5 text-2xs text-muted-foreground"
    >
      <span className="min-w-0 flex-1 truncate">Opened from Home</span>
      <Button
        type="button"
        size="xs"
        variant="secondary"
        data-testid="home-origin-return-button"
        onClick={() => returnToHomeOrigin()}
      >
        Back to {origin.title}
      </Button>
    </div>
  )
}
