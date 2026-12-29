import { create } from 'zustand'

/**
 * Broadcast channel for API-account changes (save, delete, or probe filling in
 * discovered models). Selectors and pickers subscribe so new models appear
 * without an app restart.
 */
interface ApiProviderEventsState {
  revision: number
}

export const useApiProviderEvents = create<ApiProviderEventsState>(() => ({ revision: 0 }))

/** Notify every subscriber that the saved API accounts/models changed. */
export function notifyApiProvidersChanged(): void {
  useApiProviderEvents.setState((state) => ({ revision: state.revision + 1 }))
}

/** Monotonic revision; include it in fetch effects to re-read providers. */
export function useApiProvidersRevision(): number {
  return useApiProviderEvents((state) => state.revision)
}

/** Test seam: reset the revision counter. */
export function resetApiProviderEventsForTests(): void {
  useApiProviderEvents.setState({ revision: 0 })
}
