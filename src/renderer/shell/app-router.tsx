import { lazy, Suspense } from 'react'
import { createHashRouter } from 'react-router-dom'
import { ChatRoute } from '@/components/ChatRoute'
import { Skeleton } from '@/components/ui/skeleton'
import WorkspaceLayout from '@/layouts/WorkspaceLayout'

const WorkspaceDashboard = lazy(() => import('@/pages/WorkspaceDashboard'))
const WorkspaceSnapshots = lazy(() => import('@/pages/WorkspaceSnapshots'))
const NotFound = lazy(() => import('@/pages/NotFound'))

export type AppRouter = ReturnType<typeof createHashRouter>

function RouteFallback(): React.JSX.Element {
  return <Skeleton className="h-full w-full" />
}

/**
 * Shared hash router for both renderer roots (`App.tsx` and `TauriApp.tsx`).
 *
 * Kept as a factory instead of a module-level singleton because the web root
 * must strip a `#token=` fragment (`getWebAuthToken()`) before the router
 * evaluates the location. Each host creates its router once after its own
 * bootstrap prep, then passes it into `<AppShell>`.
 */
export function createAppRouter(): AppRouter {
  return createHashRouter(
    [
      {
        path: '/',
        element: <WorkspaceLayout />,
        children: [
          {
            index: true,
            element: (
              <Suspense fallback={<RouteFallback />}>
                <WorkspaceDashboard />
              </Suspense>
            )
          },
          { path: 'c/:sessionId', element: <ChatRoute /> },
          {
            path: 'snapshots',
            element: (
              <Suspense fallback={<RouteFallback />}>
                <WorkspaceSnapshots />
              </Suspense>
            )
          }
        ]
      },
      {
        path: '*',
        element: (
          <Suspense fallback={<RouteFallback />}>
            <NotFound />
          </Suspense>
        )
      }
    ],
    {
      future: {
        v7_relativeSplatPath: true
      }
    }
  )
}
