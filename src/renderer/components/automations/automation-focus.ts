import type { AutomationId, AutomationRun, NodeId } from '@shared/types/automation.types'
import { create } from 'zustand'

export interface AutomationRunFocusRequest {
  automationId: AutomationId
  run: AutomationRun
  nodeId?: NodeId | null
}

interface AutomationFocusState {
  /** Per project, the automation its Automations tab should show next. */
  requests: Record<string, AutomationId>
  /** Per project, a validated run the Automations tab should open next. */
  runRequests: Record<string, AutomationRunFocusRequest>
  request: (projectId: string, id: AutomationId) => void
  requestRun: (projectId: string, request: AutomationRunFocusRequest) => void
  /** Called by the tab once it shows the requested automation/run. */
  clear: (projectId: string) => void
}

/**
 * Asks a project's Automations tab to select one automation or open one run.
 * Held until the tab consumes it, so a request made before the tab mounts still
 * lands.
 */
export const useAutomationFocus = create<AutomationFocusState>((set) => ({
  requests: {},
  runRequests: {},
  request: (projectId, id) =>
    set((state) => {
      const runRequests = { ...state.runRequests }
      delete runRequests[projectId]
      return { requests: { ...state.requests, [projectId]: id }, runRequests }
    }),
  requestRun: (projectId, request) =>
    set((state) => ({
      requests: { ...state.requests, [projectId]: request.automationId },
      runRequests: { ...state.runRequests, [projectId]: request }
    })),
  clear: (projectId) =>
    set((state) => {
      const requests = { ...state.requests }
      delete requests[projectId]
      const runRequests = { ...state.runRequests }
      delete runRequests[projectId]
      return { requests, runRequests }
    })
}))
