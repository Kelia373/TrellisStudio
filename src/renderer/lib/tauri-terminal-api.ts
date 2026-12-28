import type {
  GitStatus,
  IpcResult,
  PreservedTerminalEntry,
  RotatedClaim,
  SpawnedTerminal,
  TerminalApi,
  TerminalAttachResult,
  TerminalCwdChangedCallback,
  TerminalDataCallback,
  TerminalExitCallback,
  TerminalExitCodeChangedCallback,
  TerminalGitBranchChangedCallback,
  TerminalGitStatusChangedCallback,
  TerminalSpawnOptions
} from '@shared/types/ipc.types'
import type { SessionLifecyclePayload } from '@shared/types/web-terminal-protocol.types'
import { Channel, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { invokeIpcCommand } from './acp-transport/tauri-verdicts'
import { createTauriCommandEditorTransport } from './command-editor-transport'
import { forwardSessionExit, forwardSessionLifecycle } from './command-lifecycle/session-adapter'
import { entityKeyOf } from './ipc/http'
import { invokeIpc } from './ipc/tauri'
import { logFrontendError } from './log-api'
import { cleanupTauriListener, isTauriContext } from './tauri-runtime'
import {
  advanceTerminalAttachCursor,
  forgetTerminalAttachCursor,
  getTerminalAttachCursor,
  rememberTerminalAttachCursor
} from './terminal-attach-cursor'
import { recoverLostRotation } from './terminal-claim-recovery'
import { terminalCursorEpoch } from './terminal-cursor'
import { trackTerminalKill } from './terminal-kill-requests'

/**
 * IPC Event names matching Rust commands in src-tauri/src/commands.rs
 * Using kebab-case as defined in tech spec
 */
const IPC_EVENTS = {
  TERMINAL_DATA: 'terminal-data',
  TERMINAL_EXIT: 'terminal-exit',
  TERMINAL_CWD_CHANGED: 'terminal-cwd-changed',
  TERMINAL_SESSION_LIFECYCLE: 'terminal-session-lifecycle',
  TERMINAL_GIT_BRANCH_CHANGED: 'terminal-git-branch-changed',
  TERMINAL_GIT_STATUS_CHANGED: 'terminal-git-status-changed',
  TERMINAL_EXIT_CODE_CHANGED: 'terminal-exit-code-changed'
} as const

type EventPayloadMap = {
  [IPC_EVENTS.TERMINAL_SESSION_LIFECYCLE]: SessionLifecyclePayload
  [IPC_EVENTS.TERMINAL_DATA]: { id: string; data: string }
  [IPC_EVENTS.TERMINAL_EXIT]: { id: string; exitCode: number | null; signal: number | null }
  [IPC_EVENTS.TERMINAL_CWD_CHANGED]: { terminalId: string; cwd: string }
  [IPC_EVENTS.TERMINAL_GIT_BRANCH_CHANGED]: { terminalId: string; branch: string | null }
  [IPC_EVENTS.TERMINAL_GIT_STATUS_CHANGED]: { terminalId: string; status: GitStatus | null }
  [IPC_EVENTS.TERMINAL_EXIT_CODE_CHANGED]: { terminalId: string; exitCode: number }
}

type SharedListenerEntry<T> = {
  callbacks: Map<number, (payload: T) => void>
  nextCallbackId: number
  unlisten?: Promise<UnlistenFn>
}

/**
 * IPC Command names matching Rust commands in src-tauri/src/commands/terminal.rs
 */
const IPC_COMMANDS = {
  SPAWN: 'terminal_spawn',
  ATTACH: 'terminal_attach',
  LIST_PRESERVED: 'terminal_list_preserved',
  ROTATE_CLAIM: 'terminal_rotate_claim',
  REVOKE_CLAIM: 'terminal_revoke_claim',
  WRITE: 'terminal_write',
  RESIZE: 'terminal_resize',
  KILL: 'terminal_kill',
  GET_CWD: 'terminal_get_cwd',
  GET_GIT_BRANCH: 'terminal_get_git_branch',
  GET_GIT_STATUS: 'terminal_get_git_status',
  GET_EXIT_CODE: 'terminal_get_exit_code'
} as const

/** Visible notice written after an attach replay whose retained log lost history. */
const ATTACH_REPLAY_GAP_NOTICE = '\x1b[33m\r\n[output gap — some history was evicted]\r\n\x1b[0m'

/** Live lag frame sent by the desktop forwarder (not a sequence-bearing chunk). */
const ATTACH_LIVE_LAG_NOTICE_BYTES = new TextEncoder().encode(
  '\x1b[33m\r\n[output lag \u2014 some bytes were dropped]\r\n\x1b[0m'
)

function isAttachLiveLagNotice(bytes: Uint8Array): boolean {
  if (bytes.length !== ATTACH_LIVE_LAG_NOTICE_BYTES.length) return false
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== ATTACH_LIVE_LAG_NOTICE_BYTES[index]) return false
  }
  return true
}

/**
 * Spawn tracking variables to detect and prevent spawn loops
 */
const IS_DEV = import.meta.env.DEV

function devLog(...args: unknown[]): void {
  if (IS_DEV) {
    console.log(...args)
  }
}

const sharedEventListeners = new Map<keyof EventPayloadMap, SharedListenerEntry<unknown>>()

function subscribeSharedEvent<K extends keyof EventPayloadMap>(
  eventName: K,
  callback: (payload: EventPayloadMap[K]) => void,
  debugLabel: string
): () => void {
  if (!isTauriContext()) {
    if (IS_DEV) {
      devLog(`[TauriTerminalAPI] Skipping ${debugLabel} listener outside Tauri runtime`)
    }
    return () => {}
  }

  let entry = sharedEventListeners.get(eventName) as
    | SharedListenerEntry<EventPayloadMap[K]>
    | undefined

  if (!entry) {
    if (IS_DEV) {
      devLog(`[TauriTerminalAPI] Creating shared ${debugLabel} native listener`)
    }

    entry = {
      callbacks: new Map<number, (payload: EventPayloadMap[K]) => void>(),
      nextCallbackId: 0
    }

    sharedEventListeners.set(eventName, entry as SharedListenerEntry<unknown>)

    try {
      entry.unlisten = listen<EventPayloadMap[K]>(eventName, ({ payload }) => {
        const currentEntry = sharedEventListeners.get(eventName) as
          | SharedListenerEntry<EventPayloadMap[K]>
          | undefined

        if (!currentEntry) {
          return
        }

        for (const [subscriberId, subscriber] of currentEntry.callbacks.entries()) {
          try {
            subscriber(payload)
          } catch (error) {
            console.error(`[TauriTerminalAPI] Listener callback failed`, {
              eventName,
              debugLabel,
              subscriberId,
              subscriberCount: currentEntry.callbacks.size,
              error
            })
          }
        }
      }).catch((error) => {
        console.error(`[TauriTerminalAPI] Failed to register ${debugLabel} listener:`, error)
        if (sharedEventListeners.get(eventName) === (entry as SharedListenerEntry<unknown>)) {
          sharedEventListeners.delete(eventName)
        }
        return () => {}
      })
    } catch (error) {
      console.error(`[TauriTerminalAPI] Failed to register ${debugLabel} listener:`, error)
      sharedEventListeners.delete(eventName)
      return () => {}
    }
  }

  const subscriberId = entry.nextCallbackId++
  entry.callbacks.set(subscriberId, callback)

  if (IS_DEV) {
    devLog(
      `[TauriTerminalAPI] Shared ${debugLabel} subscriber added (count=${entry.callbacks.size})`
    )
  }

  return () => {
    const currentEntry = sharedEventListeners.get(eventName) as
      | SharedListenerEntry<EventPayloadMap[K]>
      | undefined

    if (!currentEntry) {
      return
    }

    currentEntry.callbacks.delete(subscriberId)

    if (IS_DEV) {
      devLog(
        `[TauriTerminalAPI] Shared ${debugLabel} subscriber removed (count=${currentEntry.callbacks.size})`
      )
    }

    if (currentEntry.callbacks.size > 0) {
      return
    }

    if (IS_DEV) {
      devLog(`[TauriTerminalAPI] Disposing shared ${debugLabel} native listener`)
    }

    sharedEventListeners.delete(eventName)
    cleanupTauriListener(currentEntry.unlisten)
  }
}

let SPAWN_CALL_COUNTER = 0
const SPAWN_CALLS: Array<{
  id: string
  timestamp: number
  shell?: string
  cwd?: string
  stack: string
}> = []

/**
 * Capture stack trace for debugging spawn calls
 */
function captureStackTrace(): string {
  const stack = new Error().stack?.split('\n').slice(3).join('\n') || ''
  return stack
}

/**
 * Create a TerminalApi implementation using Tauri IPC
 *
 * This adapter maps all TerminalApi methods to Tauri invoke() calls and event listeners.
 * It maintains the same interface as the Electron preload script for easy migration.
 */
export function createTauriTerminalApi(): TerminalApi {
  type AttachStream = {
    active: boolean
    confirmed: boolean
    paused: boolean
    pending: Uint8Array[]
  }
  type AttachJob = {
    claim: string
    lastSeq: number
    logEpoch?: string
    generation: number
    cancelled: boolean
    resolve: (result: IpcResult<TerminalAttachResult>) => void
  }
  type AttachQueueState = {
    generation: number
    running: boolean
    jobs: AttachJob[]
  }
  const commandEditor = createTauriCommandEditorTransport(invoke)
  // Per-terminal data callback stored between onData registration and spawn
  const dataCallbacks = new Set<TerminalDataCallback>()
  const exitCallbacks = new Set<TerminalExitCallback>()
  const cwdCallbacks = new Set<TerminalCwdChangedCallback>()
  const branchCallbacks = new Set<TerminalGitBranchChangedCallback>()
  const statusCallbacks = new Set<TerminalGitStatusChangedCallback>()
  const exitCodeCallbacks = new Set<TerminalExitCodeChangedCallback>()
  /** Project each terminal was spawned or listed for (recovers a rotated claim via `list_preserved`). */
  const terminalProjects = new Map<string, string>()
  /** Confirmed attach data channel per terminal (live output delivery). */
  const liveAttachStreams = new Map<string, AttachStream>()
  /** Per-terminal serial queue for actual attach IPC; independent across PTYs. */
  const attachQueues = new Map<string, AttachQueueState>()
  const terminalClosedResult = (): IpcResult<TerminalAttachResult> => ({
    success: false,
    error: 'Terminal was closed during attach',
    code: 'TERMINAL_NOT_FOUND'
  })

  const deliverSnapshot = <T>(
    terminalId: string,
    callbacks: Set<(terminalId: string, value: T) => void>,
    value: T
  ): void => {
    for (const callback of callbacks) {
      try {
        callback(terminalId, value)
      } catch (error) {
        console.error('[TauriTerminalAPI] Attach snapshot callback failed:', error)
      }
    }
  }

  /**
   * Seed terminal lifecycle/metadata state from the attach snapshot through the
   * same subscribers live change events use. Mirrors the web transport: null
   * branch/status are meaningful (detached/unknown), while null cwd/exitCode are
   * absent values and skipped.
   */
  const dispatchSnapshot = (
    terminalId: string,
    snapshot: TerminalAttachResult['snapshot'] | undefined
  ): void => {
    if (!snapshot) return
    if (snapshot.cwd !== null) {
      deliverSnapshot(terminalId, cwdCallbacks, snapshot.cwd)
    }
    deliverSnapshot(terminalId, branchCallbacks, snapshot.gitBranch)
    deliverSnapshot(terminalId, statusCallbacks, snapshot.gitStatus)
    if (snapshot.exitCode !== null) {
      deliverSnapshot(terminalId, exitCodeCallbacks, snapshot.exitCode)
    }
    if (snapshot.exited) {
      const exitCode = snapshot.exitCode ?? -1
      for (const callback of exitCallbacks) {
        try {
          callback(terminalId, exitCode, undefined)
        } catch (error) {
          console.error('[TauriTerminalAPI] Attach snapshot callback failed:', error)
        }
      }
    }
  }
  const _registerListener = <T>(
    eventName: string,
    callback: (payload: T) => void,
    debugLabel: string
  ): (() => void) => {
    if (!isTauriContext()) {
      if (import.meta.env.DEV) {
        devLog(`[TauriTerminalAPI] Skipping ${debugLabel} listener outside Tauri runtime`)
      }
      return () => {}
    }

    let unlisten: Promise<UnlistenFn> | undefined

    try {
      unlisten = listen<T>(eventName, ({ payload }) => {
        callback(payload)
      })
    } catch (error) {
      console.error(`[TauriTerminalAPI] Failed to register ${debugLabel} listener:`, error)
      return () => {}
    }

    return () => {
      cleanupTauriListener(unlisten)
    }
  }

  /**
   * CAP-3: attach to a terminal's output stream with terminalId + claim +
   * lastSeq. The host verifies the credential BEFORE any replay; every
   * verification failure resolves to the generic UNAUTHORIZED error with no
   * terminal metadata or output. Output streams through a dedicated raw
   * channel (parity with the spawn channel), and the response's `latestSeq`
   * is the desktop reattach cursor.
   */
  /**
   * Run one actual desktop attach IPC for a terminal. Callers serialize this
   * per terminal via `attachQueues`; tasks for different PTYs run in parallel.
   */
  const runAttachIpc = async (
    terminalId: string,
    claim: string,
    lastSeq: number,
    logEpoch: string | undefined,
    isCurrent: () => boolean
  ): Promise<IpcResult<TerminalAttachResult>> => {
    const on_data = new Channel<ArrayBuffer>()
    const deliver = (bytes: Uint8Array): void => {
      for (const callback of dataCallbacks) {
        try {
          callback(terminalId, bytes)
        } catch (err) {
          console.error('[BinaryChannel] Error in attach data callback:', err)
        }
      }
    }
    // The host streams the replay through the channel BEFORE the attach
    // result resolves, and only the result says whether the cursor was
    // refused (`reset`). Hold the replay until then so a reset can clear the
    // terminal first.
    //
    // While this attach is in flight, the previous confirmed stream is paused
    // and its incoming live bytes are buffered (not dropped): on rejection the
    // old forwarder remains authoritative, so those bytes are delivered in
    // order exactly once and advance the cursor; on success the host replaces
    // the forwarder and replays everything after the effective cursor, so the
    // buffered old bytes are discarded to avoid duplication.
    const previousStream = liveAttachStreams.get(terminalId)
    if (previousStream) previousStream.paused = true
    const stream: AttachStream = {
      active: true,
      confirmed: false,
      paused: false,
      pending: []
    }
    let held: Uint8Array[] | null = []
    const handleLiveBytes = (bytes: Uint8Array): void => {
      if (isAttachLiveLagNotice(bytes)) {
        // A lag notice does not carry a sequence increment and the receiver
        // missed chunks: invalidate the cursor so the next attach resets and
        // replays rather than guessing a gap offset.
        forgetTerminalAttachCursor(terminalId)
      } else {
        advanceTerminalAttachCursor(terminalId)
      }
      deliver(bytes)
    }
    const flushPending = (target: AttachStream): void => {
      const queued = target.pending
      target.pending = []
      for (let index = 0; index < queued.length; index++) {
        if (!target.active) return
        if (target.paused) {
          target.pending = [...queued.slice(index), ...target.pending]
          return
        }
        handleLiveBytes(queued[index])
      }
    }
    on_data.onmessage = (buf: ArrayBuffer) => {
      if (!stream.active) return
      const bytes = new Uint8Array(buf)
      if (!stream.confirmed && held) {
        held.push(bytes)
        return
      }
      if (stream.paused) {
        stream.pending.push(bytes)
        return
      }
      handleLiveBytes(bytes)
    }
    const result = await invokeIpc<TerminalAttachResult>(IPC_COMMANDS.ATTACH, {
      terminalId,
      claim,
      lastSeq,
      // A nonzero cursor without its epoch is untrusted (see terminal-cursor).
      logEpoch: terminalCursorEpoch(lastSeq, logEpoch),
      onData: on_data
    })
    if (!isCurrent()) {
      // kill succeeded while this IPC was in flight: discard its channel and
      // never install a stream/cursor after the terminal is gone.
      stream.active = false
      held = null
      on_data.onmessage = () => {}
      return terminalClosedResult()
    }
    if (!result.success) {
      // Rejected (or failed) before the host replaced the forwarder: release
      // this channel, restore the previous stream and drain the old output
      // that arrived while this attempt was pending, in order, once.
      stream.active = false
      held = null
      on_data.onmessage = () => {}
      if (previousStream) {
        previousStream.paused = false
        liveAttachStreams.set(terminalId, previousStream)
        flushPending(previousStream)
      } else if (liveAttachStreams.get(terminalId) === stream) {
        liveAttachStreams.delete(terminalId)
      }
      return result
    }
    if (previousStream) {
      // Success replaces the host forwarder; old buffered bytes are covered
      // by the new replay from the effective cursor (discard to avoid duplicates).
      previousStream.active = false
      previousStream.paused = false
      previousStream.pending = []
    }
    stream.confirmed = true
    stream.paused = true // hold any reentrant pre-commit live bytes until replay is delivered
    liveAttachStreams.set(terminalId, stream)
    if (result.data.reset) {
      // The cursor did not belong to this terminal's log: discard what was
      // rendered (RIS, ESC c) before the full replay, as the web path does.
      deliver(new Uint8Array([0x1b, 0x63]))
    }
    const replay = held
    held = null
    for (const bytes of replay) deliver(bytes)
    if (result.data.gap) {
      // The retained log no longer reaches the cursor: make the lost history
      // visible before live output continues (same notice as the web path).
      deliver(new TextEncoder().encode(ATTACH_REPLAY_GAP_NOTICE))
    }
    // Protocol boundary: the raw-bytes Channel carries no seq or replay/live
    // marker. If the newly spawned forwarder sends live output before the
    // attach response resolves, it is indistinguishable from replay chunks and
    // sits in `replay` above; delivery order is preserved, but this cursor is
    // only `result.data.latestSeq`. Counting that pre-response live chunk
    // exactly would need protocol metadata (unchanged), so in that rare race
    // the cursor can lag and a later resume may redeliver that chunk once
    // rather than risk over-counting replay as live.
    rememberTerminalAttachCursor(terminalId, {
      lastSeq: result.data.latestSeq,
      logEpoch: result.data.logEpoch
    })
    dispatchSnapshot(terminalId, result.data.snapshot)
    stream.paused = false
    flushPending(stream)
    return result
  }

  /**
   * Serialize actual attach IPC per PTY. This prevents the host single-active
   * forwarder from being replaced by an earlier command after a newer command
   * already completed (A success -> B validation failure must keep A alive),
   * while attaches for different terminals still run concurrently.
   *
   * A queued resume request (`lastSeq > 0` with an epoch) is re-based to the
   * latest frontend cursor when it starts, because the preceding attach may
   * have delivered/replayed output or advanced the cursor while it waited.
   */
  const pumpAttachQueue = async (
    terminalId: string,
    queueState: AttachQueueState
  ): Promise<void> => {
    try {
      while (queueState.jobs.length > 0) {
        const job = queueState.jobs.shift()!
        if (job.cancelled || job.generation !== queueState.generation) {
          job.resolve(terminalClosedResult())
          continue
        }
        // A queued resume cursor may be stale: the preceding attach may have
        // delivered/replayed output or advanced the cursor while this waited.
        const wantsResume = job.lastSeq > 0 && Boolean(job.logEpoch)
        const currentCursor = wantsResume ? getTerminalAttachCursor(terminalId) : undefined
        const effectiveLastSeq = currentCursor ? currentCursor.lastSeq : job.lastSeq
        const effectiveLogEpoch = currentCursor ? currentCursor.logEpoch : job.logEpoch
        const result = await runAttachIpc(
          terminalId,
          job.claim,
          effectiveLastSeq,
          effectiveLogEpoch,
          () => !job.cancelled && job.generation === queueState.generation
        )
        if (job.cancelled || job.generation !== queueState.generation) {
          job.resolve(terminalClosedResult())
        } else {
          job.resolve(result)
        }
      }
    } finally {
      queueState.running = false
      if (queueState.jobs.length > 0) {
        queueState.running = true
        void pumpAttachQueue(terminalId, queueState)
      } else if (attachQueues.get(terminalId) === queueState) {
        attachQueues.delete(terminalId)
      }
    }
  }

  const attach = (
    terminalId: string,
    claim: string,
    lastSeq: number,
    logEpoch?: string
  ): Promise<IpcResult<TerminalAttachResult>> => {
    // Never present an id-only attach — the credential is the gate.
    if (!claim) {
      return Promise.resolve({ success: false, error: 'Unauthorized', code: 'UNAUTHORIZED' })
    }
    let state = attachQueues.get(terminalId)
    if (!state) {
      state = { generation: 0, running: false, jobs: [] }
      attachQueues.set(terminalId, state)
    }
    const queueState = state
    return new Promise((resolve) => {
      queueState.jobs.push({
        claim,
        lastSeq,
        logEpoch,
        generation: queueState.generation,
        cancelled: false,
        resolve
      })
      if (queueState.running) return
      queueState.running = true
      void pumpAttachQueue(terminalId, queueState)
    })
  }
  async function listPreserved(
    projectId: string,
    terminalId?: string
  ): Promise<IpcResult<PreservedTerminalEntry[]>> {
    const result = await invokeIpc<PreservedTerminalEntry[]>(IPC_COMMANDS.LIST_PRESERVED, {
      projectId,
      terminalId
    })
    if (!result.success) {
      void logFrontendError({
        level: 'warn',
        source: 'TauriTerminalAPI.listPreserved',
        message: `list preserved terminals failed (${result.code ?? 'UNKNOWN'})`
      })
      return result
    }
    for (const entry of result.data) terminalProjects.set(entry.id, projectId)
    return result
  }

  return {
    submitCommand: commandEditor.submitCommand,
    requestCompletion: commandEditor.requestCompletion,
    cancelCompletion: commandEditor.cancelCompletion,
    restorePrompt: commandEditor.restorePrompt,
    /**
     * Spawn a new terminal PTY
     *
     * CAP-3: the successful result carries the issued `claim` credential —
     * spawn is the only issuance path. Callers must store the claim in the
     * terminal store (in-memory only; it is never persisted).
     */
    async spawn(options?: TerminalSpawnOptions): Promise<IpcResult<SpawnedTerminal>> {
      if (IS_DEV) {
        const spawnId = `spawn-${SPAWN_CALL_COUNTER++}-${Date.now().toString(36)}`
        const stack = captureStackTrace()

        const callInfo = {
          id: spawnId,
          timestamp: Date.now(),
          shell: options?.shell,
          cwd: options?.cwd,
          stack
        }

        SPAWN_CALLS.push(callInfo)

        devLog('═══════════════════════════════════════════════════════════════')
        devLog('[SPAWN CALL]', {
          id: spawnId,
          totalCalls: SPAWN_CALLS.length,
          options,
          stackTrace: stack,
          recentCalls: SPAWN_CALLS.slice(-5).map((c) => ({
            id: c.id,
            time: new Date(c.timestamp).toISOString().split('T')[1].slice(0, 12),
            shell: c.shell,
            cwd: c.cwd
          }))
        })
        devLog('═══════════════════════════════════════════════════════════════')

        if (SPAWN_CALLS.length >= 5) {
          const last5 = SPAWN_CALLS.slice(-5)
          const timeSpan = last5[4].timestamp - last5[0].timestamp
          if (timeSpan < 2000) {
            console.warn('⚠️ Rapid spawns detected', {
              callCount: last5.length,
              timeSpan: `${timeSpan}ms`,
              calls: last5.map((c) => ({
                id: c.id,
                time: new Date(c.timestamp).toISOString().split('T')[1].slice(0, 12),
                stack: c.stack
              }))
            })
          }
        }

        if (SPAWN_CALLS.length >= 10) {
          console.debug(`Spawn tracking: ${SPAWN_CALLS.length} terminals spawned`)
        }
      }

      // Create a binary data channel for this terminal session.
      // PTY output arrives as ArrayBuffer with no JSON encoding overhead.
      const on_data = new Channel<ArrayBuffer>()

      // Capture terminal ID from the invoke response once available.
      // We pass the channel to Rust synchronously. The channel's onmessage
      // fires with ArrayBuffer chunks as they arrive. We dispatch to all
      // registered TerminalDataCallback instances, but we need the terminal ID
      // which we get from the spawn result.
      //
      // We handle this by buffering data in-flight before the spawn result
      // arrives (unlikely but possible with fast PTY output).
      let pendingBuffer: Uint8Array[] = []
      let capturedTerminalId: string | null = null

      on_data.onmessage = (buf: ArrayBuffer) => {
        const bytes = new Uint8Array(buf)

        if (capturedTerminalId) {
          // Normal path: we know the terminal ID
          for (const callback of dataCallbacks) {
            try {
              callback(capturedTerminalId, bytes)
            } catch (err) {
              console.error('[BinaryChannel] Error in data callback:', err)
            }
          }
        } else {
          // Data arrived before spawn result — buffer it
          pendingBuffer.push(bytes)
        }
      }

      // One id per spawn intent, minted + journaled by the engine (every call
      // site goes through this facade). A resend after a lost reply carries the
      // SAME id: the host answers with the existing terminal and a FRESH claim,
      // and drops this call's new Channel — the first spawn's Channel stays
      // bound to the PTY (possibly an abandoned one), so a replayed spawn is
      // followed by an attach with the fresh claim and ignores this Channel.
      let replayed = false
      const result = await invokeIpcCommand<SpawnedTerminal>(
        IPC_COMMANDS.SPAWN,
        (commandId) => ({ options: { ...options, commandId }, onData: on_data }),
        {
          kind: 'terminal_spawn',
          // A new terminal is a new intent: never answer it with the PTY an earlier,
          // unconfirmed spawn of the same project/cwd/program made. (An in-call
          // resend still reuses its id.)
          fresh: true,
          entityKey: entityKeyOf(
            options?.projectId,
            options?.cwd,
            options?.program ?? options?.shell
          ),
          onRun: (run) => {
            replayed = run.resent
          }
        }
      )

      if (result.success && result.data && replayed) {
        pendingBuffer = []
        on_data.onmessage = () => {}
        const attached = await attach(result.data.id, result.data.claim, 0)
        if (!attached.success) {
          // The PTY exists but its output cannot be received: do not orphan it.
          void invokeIpcCommand<void>(
            IPC_COMMANDS.KILL,
            { terminalId: result.data.id },
            { kind: 'terminal_kill', entityKey: result.data.id }
          )
          return { success: false, error: attached.error, code: attached.code }
        }
      } else if (result.success && result.data) {
        capturedTerminalId = result.data.id

        // Flush any buffered data that arrived before we knew the terminal ID
        if (pendingBuffer.length > 0) {
          for (const bytes of pendingBuffer) {
            for (const callback of dataCallbacks) {
              try {
                callback(capturedTerminalId, bytes)
              } catch (err) {
                console.error('[BinaryChannel] Error in buffered data callback:', err)
              }
            }
          }
          pendingBuffer = []
        }
      } else {
        // Spawn failed — clean up channel to prevent memory leaks
        pendingBuffer = []
        on_data.onmessage = () => {}
      }

      if (result.success && options?.projectId) {
        terminalProjects.set(result.data.id, options.projectId)
      }
      return result
    },

    attach,

    listPreserved,

    /**
     * CAP-3: possession-based rotation — the returned credential replaces the
     * presented one atomically.
     */
    async rotateClaim(terminalId: string, claim: string): Promise<IpcResult<RotatedClaim>> {
      const result = await invokeIpcCommand<RotatedClaim>(
        IPC_COMMANDS.ROTATE_CLAIM,
        { terminalId, claim },
        { kind: 'terminal_rotate_claim', entityKey: terminalId }
      )
      return recoverLostRotation(
        result,
        terminalId,
        terminalProjects.get(terminalId),
        listPreserved
      )
    },

    /**
     * CAP-3: revoke the credential; the PTY keeps running.
     */
    async revokeClaim(terminalId: string, claim: string): Promise<IpcResult<void>> {
      return invokeIpcCommand<void>(
        IPC_COMMANDS.REVOKE_CLAIM,
        { terminalId, claim },
        { kind: 'terminal_revoke_claim', entityKey: terminalId }
      )
    },

    /**
     * Write data to terminal PTY
     */
    async write(terminalId: string, data: string): Promise<IpcResult<void>> {
      // No commandId: the desktop IPC has no lost-reply window, and an id per
      // keystroke would flood the host's shared ledger.
      return invokeIpc<void>(IPC_COMMANDS.WRITE, { terminalId, data })
    },

    /**
     * Resize terminal PTY
     */
    async resize(terminalId: string, cols: number, rows: number): Promise<IpcResult<void>> {
      return invokeIpc<void>(IPC_COMMANDS.RESIZE, { terminalId, cols, rows })
    },

    /**
     * Kill terminal PTY
     */
    async kill(terminalId: string): Promise<IpcResult<void>> {
      const result = await trackTerminalKill(terminalId, () =>
        invokeIpcCommand<void>(
          IPC_COMMANDS.KILL,
          { terminalId },
          { kind: 'terminal_kill', entityKey: terminalId }
        )
      )
      // Preserve project/claim recovery provenance when the kill failed or
      // threw (the terminal may still be alive and retryable).
      if (result.success) {
        terminalProjects.delete(terminalId)
        forgetTerminalAttachCursor(terminalId)
        const stream = liveAttachStreams.get(terminalId)
        if (stream) {
          stream.active = false
          stream.paused = false
          stream.pending = []
        }
        liveAttachStreams.delete(terminalId)
        const queueState = attachQueues.get(terminalId)
        if (queueState) {
          // Cancel queued attaches and invalidate the in-flight one so none can
          // resurrect a stream/cursor after the kill succeeded.
          queueState.generation += 1
          const pendingJobs = queueState.jobs
          queueState.jobs = []
          for (const job of pendingJobs) {
            job.cancelled = true
            job.resolve(terminalClosedResult())
          }
          if (!queueState.running && attachQueues.get(terminalId) === queueState) {
            attachQueues.delete(terminalId)
          }
        }
      }
      return result
    },

    /**
     * Subscribe to terminal data events (binary channel)
     * Each callback receives (terminalId, data as Uint8Array).
     *
     * Data arrives via per-terminal Tauri Channels created during spawn(),
     * then dispatched to registered callbacks.
     */
    onData(callback: TerminalDataCallback): () => void {
      dataCallbacks.add(callback)
      return () => {
        dataCallbacks.delete(callback)
      }
    },

    /**
     * Subscribe to terminal exit events
     * Returns cleanup function (UnlistenFn)
     */
    onExit(callback: TerminalExitCallback): () => void {
      exitCallbacks.add(callback)
      const stop = subscribeSharedEvent(
        IPC_EVENTS.TERMINAL_EXIT,
        (payload) => {
          if (import.meta.env.DEV) {
            devLog(`[TauriTerminalAPI] Terminal ${payload.id} exited with code ${payload.exitCode}`)
          }
          forwardSessionExit(payload.id)
          callback(payload.id, payload.exitCode ?? -1, payload.signal ?? undefined)
        },
        'terminal-exit'
      )
      return () => {
        exitCallbacks.delete(callback)
        stop()
      }
    },

    /**
     * Subscribe to CWD change events
     * Returns cleanup function (UnlistenFn)
     */
    onCwdChanged(callback: TerminalCwdChangedCallback): () => void {
      cwdCallbacks.add(callback)
      const stopLifecycle = subscribeSharedEvent(
        IPC_EVENTS.TERMINAL_SESSION_LIFECYCLE,
        (event) => {
          forwardSessionLifecycle(event)
        },
        'terminal-session-lifecycle'
      )
      const stopCwd = subscribeSharedEvent(
        IPC_EVENTS.TERMINAL_CWD_CHANGED,
        (payload) => {
          callback(payload.terminalId, payload.cwd)
        },
        'terminal-cwd-changed'
      )
      return () => {
        cwdCallbacks.delete(callback)
        stopLifecycle()
        stopCwd()
      }
    },

    /**
     * Get current working directory for terminal
     */
    async getCwd(terminalId: string): Promise<IpcResult<string | null>> {
      return invokeIpc<string | null>(IPC_COMMANDS.GET_CWD, { terminalId })
    },

    /**
     * Subscribe to git branch change events
     * Returns cleanup function (UnlistenFn)
     */
    onGitBranchChanged(callback: TerminalGitBranchChangedCallback): () => void {
      branchCallbacks.add(callback)
      const stop = subscribeSharedEvent(
        IPC_EVENTS.TERMINAL_GIT_BRANCH_CHANGED,
        (payload) => {
          callback(payload.terminalId, payload.branch)
        },
        'terminal-git-branch-changed'
      )
      return () => {
        branchCallbacks.delete(callback)
        stop()
      }
    },

    /**
     * Get git branch for terminal
     */
    async getGitBranch(terminalId: string): Promise<IpcResult<string | null>> {
      return invokeIpc<string | null>(IPC_COMMANDS.GET_GIT_BRANCH, { terminalId })
    },

    /**
     * Subscribe to git status change events
     * Returns cleanup function (UnlistenFn)
     */
    onGitStatusChanged(callback: TerminalGitStatusChangedCallback): () => void {
      statusCallbacks.add(callback)
      const stop = subscribeSharedEvent(
        IPC_EVENTS.TERMINAL_GIT_STATUS_CHANGED,
        (payload) => {
          callback(payload.terminalId, payload.status)
        },
        'terminal-git-status-changed'
      )
      return () => {
        statusCallbacks.delete(callback)
        stop()
      }
    },

    /**
     * Get git status for terminal
     */
    async getGitStatus(terminalId: string): Promise<IpcResult<GitStatus | null>> {
      return invokeIpc<GitStatus | null>(IPC_COMMANDS.GET_GIT_STATUS, { terminalId })
    },

    /**
     * Subscribe to exit code change events
     * Returns cleanup function (UnlistenFn)
     */
    onExitCodeChanged(callback: TerminalExitCodeChangedCallback): () => void {
      exitCodeCallbacks.add(callback)
      const stop = subscribeSharedEvent(
        IPC_EVENTS.TERMINAL_EXIT_CODE_CHANGED,
        (payload) => {
          callback(payload.terminalId, payload.exitCode)
        },
        'terminal-exit-code-changed'
      )
      return () => {
        exitCodeCallbacks.delete(callback)
        stop()
      }
    },

    /**
     * Get exit code for terminal
     */
    async getExitCode(terminalId: string): Promise<IpcResult<number | null>> {
      return invokeIpc<number | null>(IPC_COMMANDS.GET_EXIT_CODE, { terminalId })
    }
  }
}

/**
 * Expose spawn tracking for debugging
 * Access via: window.__TERMUL_SPAWN_TRACKER__
 */
if (typeof window !== 'undefined' && IS_DEV) {
  const globalDebug = window as unknown as Record<string, unknown>
  globalDebug.__TERMUL_SPAWN_TRACKER__ = {
    getCalls: () => [...SPAWN_CALLS],
    getCallCount: () => SPAWN_CALLS.length,
    clearCalls: () => {
      SPAWN_CALLS.length = 0
    },
    getLastNCalls: (n: number) => SPAWN_CALLS.slice(-n),
    printSummary: () => {
      console.table(
        SPAWN_CALLS.map((c) => ({
          id: c.id,
          time: new Date(c.timestamp).toISOString().split('T')[1].slice(0, 12),
          shell: c.shell || 'N/A',
          cwd: c.cwd || 'N/A',
          caller: c.stack.split(' <- ')[0] || 'unknown'
        }))
      )
      devLog(`Total spawn calls: ${SPAWN_CALLS.length}`)

      // Detect potential loops
      if (SPAWN_CALLS.length >= 5) {
        const last5 = SPAWN_CALLS.slice(-5)
        const timeSpan = last5[4].timestamp - last5[0].timestamp
        if (timeSpan < 2000) {
          console.error('🚨 POTENTIAL SPAWN LOOP DETECTED 🚨')
          console.error('5 spawns within', timeSpan, 'ms')
          console.table(last5)
        }
      }
    }
  }
}
