import type { FileSearchResponse } from '@shared/types/ipc.types'
import { logFrontendError } from './log-api'
import { webServerSearch } from './web-server-api'

// ----- Web content-search event channel (Item #274, PWA Phase 1) -----------
//
// The desktop transport streams `search-content-batch`/-`done` Tauri events.
// On web there is no Tauri event bus and no `/search/ws` endpoint, so
// `searchContentStreamStart` runs the one-shot `POST /search/content` HTTP
// request and fans its result out through this emitter to the SAME
// `onSearchContentBatch`/`onSearchContentDone` callbacks. Consumers (the file
// explorer store) keep one code path: start → batch → done.
//
// Each start is stamped with a generation token. A later start (rapid query
// change) or a cancel invalidates every earlier token, so a late response from
// an older one-shot request is dropped even when the server still completes
// that request (the one-shot HTTP request is deliberately not aborted — there
// is no server-side child registry for it).

type WebContentBatchEvent = {
  searchId: string
  results: FileSearchResponse['results']
  truncated: boolean
}

type WebContentDoneEvent = {
  searchId: string
  truncated: boolean
  scannedFiles: number
  failedFiles: number
  code?: string
  error?: string
}

export const webContentBatchCallbacks = new Set<(event: WebContentBatchEvent) => void>()
export const webContentDoneCallbacks = new Set<(event: WebContentDoneEvent) => void>()

let contentGenerationSeq = 0
let activeContentGeneration = 0
let activeContentSearchId: string | null = null
const cancelledWebContentSearches = new Set<string>()

function emitWebContentBatch(event: WebContentBatchEvent): void {
  for (const cb of webContentBatchCallbacks) cb(event)
}

function emitWebContentDone(event: WebContentDoneEvent): void {
  for (const cb of webContentDoneCallbacks) cb(event)
}

function isCurrentContentSearch(searchId: string, generation: number): boolean {
  return (
    generation === activeContentGeneration &&
    activeContentSearchId === searchId &&
    !cancelledWebContentSearches.has(searchId)
  )
}

/**
 * Run the web one-shot content search and emit the batch + done events for
 * `searchId`. Superseded or cancelled searches drop their response silently.
 * Failures surface as a done event carrying the transport error, never as a
 * rejected promise; the independent filename search channel is untouched.
 */
export async function runWebContentSearch(
  searchId: string,
  scopeRoot: string,
  rootPath: string,
  query: string
): Promise<void> {
  cancelledWebContentSearches.delete(searchId)
  const generation = ++contentGenerationSeq
  activeContentGeneration = generation
  activeContentSearchId = searchId
  try {
    const data = await webServerSearch.content(scopeRoot, rootPath, query)
    if (!isCurrentContentSearch(searchId, generation)) return
    emitWebContentBatch({
      searchId,
      results: data.results,
      truncated: data.truncated
    })
    emitWebContentDone({
      searchId,
      truncated: data.truncated,
      scannedFiles: data.scannedFiles,
      failedFiles: data.failedFiles
    })
  } catch (err) {
    if (!isCurrentContentSearch(searchId, generation)) return
    logFrontendError({
      level: 'warn',
      source: 'tauri-filesystem-api.webContentSearch',
      message: `web content search failed: ${err instanceof Error ? err.message : String(err)}`
    })
    emitWebContentDone({
      searchId,
      truncated: false,
      scannedFiles: 0,
      failedFiles: 0,
      code: 'SEARCH_ERROR',
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

/**
 * Cancel a web content search. The in-flight one-shot request still completes
 * on the wire; its generation is invalidated so its response is discarded.
 */
export function cancelWebContentSearch(searchId: string): void {
  cancelledWebContentSearches.add(searchId)
  if (activeContentSearchId === searchId) {
    activeContentGeneration = ++contentGenerationSeq
    activeContentSearchId = null
  }
}

/** @internal Testing only - reset module state */
export function _resetWebContentSearchForTesting(): void {
  webContentBatchCallbacks.clear()
  webContentDoneCallbacks.clear()
  cancelledWebContentSearches.clear()
  activeContentGeneration = 0
  activeContentSearchId = null
  contentGenerationSeq = 0
}
