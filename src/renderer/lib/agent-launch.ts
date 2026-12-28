/**
 * ADR-004.4: Launch orchestration for terminal-native CLI agents.
 *
 * Sibling of `terminal-spawn.ts`. Reuses the same store-read / env /
 * symlink mechanics, differing only in: building the agent argv from the Agent
 * Registry, passing `program`/`args`/`kind:'agent'` to the spawn primitive
 * (ADR-004.2), and tagging the created Terminal record with descriptive-only
 * agent metadata (ADR-004.4).
 *
 * The user's prompt is delivered to the PTY as a discrete argv element and is
 * NEVER shell-interpolated — the Rust spawn path (argv on POSIX, audited
 * command-line quoting on Windows) guarantees this.
 */

import { buildAgentArgv, type TerminalAgentDefinition } from '@/lib/agents/agent-registry'
import { terminalApi } from '@/lib/api'
import { passThroughProjectEnv, resolveAgentEnv } from '@/lib/env-parser'
import { logFrontendError } from '@/lib/log-api'
import { committedPaneProject, paneHome } from '@/lib/pane-target'
import { ensureWorktreeSymlinks } from '@/lib/worktree-context'
import { useProjectStore } from '@/stores/project-store'
import { useTerminalStore } from '@/stores/terminal-store'
import { useWorkspaceStore } from '@/stores/workspace-store'

/** Re-exported for restore/spawn paths that merge agent env with project env. */
export { resolveAgentEnv }

export interface LaunchAgentOptions {
  /** Project environment variables for spawn. */
  envVars?: Array<{ key: string; value: string; enabled?: boolean }>
}

export interface LaunchAgentResult {
  success: boolean
  error?: string
  terminalId?: string
}

interface ReleasePtyResult {
  released: boolean
  detail?: string
}

/** Release one freshly spawned PTY and surface a refusal/throw instead of hiding it. */
async function releaseSpawnedPty(ptyId: string): Promise<ReleasePtyResult> {
  try {
    const result = await terminalApi.kill(ptyId)
    if (!result?.success) {
      const detail = result
        ? [result.code, result.error].filter(Boolean).join(': ') || 'kill failed'
        : 'no response'
      return { released: false, detail }
    }
    return { released: true }
  } catch (error) {
    return {
      released: false,
      detail: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * Launch a CLI agent's interactive TUI in a specific workspace pane.
 *
 * Reads stores via getState() at call time. Returns a result object so callers
 * decide how to surface errors. On success the pane gains a terminal tab whose
 * foreground process is the agent binary, seeded with `prompt`.
 */
export async function launchAgentInPane(
  paneId: string,
  projectId: string,
  cwd: string,
  def: TerminalAgentDefinition,
  prompt: string | undefined,
  options?: LaunchAgentOptions
): Promise<LaunchAgentResult> {
  const workspaceStore = useWorkspaceStore.getState()

  const project = useProjectStore.getState().projects.find((p) => p.id === projectId)

  // Preflight: only the project whose tree is the committed workspace may
  // start here. During a slow switch the selected project is already the next
  // one while the previous project's pane tree is still on screen: that pane
  // id must not spawn an agent for the incoming project.
  if (committedPaneProject(paneId) !== projectId) {
    return { success: false, error: 'The project is still opening. Try again in a moment.' }
  }

  try {
    // Ensure worktree symlinks are present when launching into a worktree path.
    if (project?.worktrees?.some((w) => w.path === cwd)) {
      await ensureWorktreeSymlinks(projectId)
    }

    // The await can outlive the pane or a project switch: re-check the committed
    // workspace before spawning so no PTY is created for a pane that is gone.
    if (committedPaneProject(paneId) !== projectId) {
      void logFrontendError({
        level: 'info',
        source: 'agent-launch',
        message: `Launch cancelled before spawn: pane ${paneId} of project ${projectId} is no longer on screen`
      })
      return { success: false, error: 'The pane closed before the agent started.' }
    }

    // Resolve project env vars for spawn (same as terminal spawn).
    const { env: projectEnv, hasProjectEnv } = passThroughProjectEnv(
      options?.envVars ?? project?.envVars
    )

    // Merge any agent-declared env on top of project env. Values may reference
    // an existing var with a leading `$` (resolved against the project env).
    const agentEnv = resolveAgentEnv(def.env, projectEnv)
    const mergedEnv = { ...projectEnv, ...agentEnv }
    const hasEnv = hasProjectEnv || Object.keys(agentEnv).length > 0

    // Build argv from the registry definition + prompt (pure, injection-safe).
    const { program, args } = buildAgentArgv(def, prompt)

    const spawnResult = await terminalApi.spawn({
      projectId,
      cwd,
      program,
      args,
      kind: 'agent',
      ...(hasEnv ? { env: mergedEnv } : {})
    })

    if (!spawnResult.success) {
      return {
        success: false,
        error: spawnResult.error || 'Failed to launch agent'
      }
    }

    const ptyId = spawnResult.data.id
    const terminalId = Date.now().toString()
    const agentArgsCopy = [...def.baseArgs]
    const terminalRecord = {
      id: terminalId,
      name: def.name,
      projectId,
      shell: program,
      cwd,
      output: [],
      healthStatus: 'running' as const,
      isHidden: false,
      ptyId,
      // ADR-004.4: descriptive-only agent metadata
      kind: 'agent' as const,
      agentId: def.id,
      agentName: def.name,
      agentProgram: program,
      agentArgs: agentArgsCopy,
      // CAP-3: the issued lease credential, captured in the SAME batched
      // set() as the ptyId — it is in-memory only and never persisted.
      ...(spawnResult.data.claim ? { claim: spawnResult.data.claim } : {})
    }
    // CRITICAL: Batch all terminal store mutations into a single set() call to
    // prevent intermediate Zustand subscriptions from firing syncTerminalTabs
    // before the terminal has a ptyId or the tab has been added to the pane.
    // The old approach (addTerminal → setTerminalAgentMetadata → setTerminalPtyId)
    // triggered 3+ separate re-renders, each one making the terminal look
    // "orphaned" to syncTerminalTabs, which removed the tab and cascaded into
    // a MOUNT/UNMOUNT storm.
    const keepTerminalRecord = (): void => {
      const live = useTerminalStore.getState()
      live.setTerminals([...live.terminals, { ...terminalRecord }])
    }

    // The spawn can outlive a project switch the user started meanwhile: the
    // tab goes to the pane it was asked for, in its own project's tree
    // (visible or parked).
    const home = paneHome(projectId, paneId)
    if (!home) {
      const release = await releaseSpawnedPty(ptyId)
      if (!release.released) {
        // Keep this launch's record so the still-running PTY stays findable.
        keepTerminalRecord()
        const detail = release.detail || 'kill failed'
        void logFrontendError({
          level: 'warn',
          source: 'agent-launch',
          message: `Could not release PTY ${ptyId}: pane ${paneId} of project ${projectId} is gone (${detail}); kept terminal ${terminalId} for recovery`
        })
        return {
          success: false,
          terminalId,
          error: `The pane closed before the agent started; could not stop its terminal (${ptyId}): ${detail}. It was kept for recovery.`
        }
      }
      void logFrontendError({
        level: 'info',
        source: 'agent-launch',
        message: `Released PTY ${ptyId}: pane ${paneId} of project ${projectId} is gone`
      })
      return { success: false, error: 'The pane closed before the agent started.' }
    }

    keepTerminalRecord()

    const tab = {
      type: 'terminal' as const,
      id: `term-${terminalId}`,
      terminalId
    }
    let added = true
    if (home === 'visible') {
      workspaceStore.addTabToPane(paneId, tab)
    } else {
      added = workspaceStore.addTabToParkedPane(projectId, paneId, tab)
    }

    if (!added) {
      // The pane disappeared between the home check and the tab write (or the
      // parked tree changed). Release only this launch's PTY/record.
      const release = await releaseSpawnedPty(ptyId)
      if (!release.released) {
        const detail = release.detail || 'kill failed'
        void logFrontendError({
          level: 'warn',
          source: 'agent-launch',
          message: `Could not release PTY ${ptyId} after pane ${paneId} of project ${projectId} closed (${detail}); kept terminal ${terminalId} for recovery`
        })
        return {
          success: false,
          terminalId,
          error: `The pane closed before the agent started; could not stop its terminal (${ptyId}): ${detail}. It was kept for recovery.`
        }
      }
      const live = useTerminalStore.getState()
      // Drop only this launch's exact record (matching id AND ptyId); other
      // terminals and processes are never touched.
      live.setTerminals(live.terminals.filter((t) => !(t.id === terminalId && t.ptyId === ptyId)))
      void logFrontendError({
        level: 'info',
        source: 'agent-launch',
        message: `Released PTY ${ptyId}: pane ${paneId} of project ${projectId} is gone`
      })
      return { success: false, error: 'The pane closed before the agent started.' }
    }

    // Only the visible project's terminal may become the global selection.
    // A late parked arrival must not steal the selected terminal of the
    // project currently on screen (or change its snapshot activeTerminalId).
    if (home === 'visible') {
      useTerminalStore.getState().selectTerminal(terminalId)
    }

    return { success: true, terminalId }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * Convenience wrapper: reads the active pane
 * from the store, then launches the agent. Used by the
 * launcher UI and command bar.
 */
export async function launchAgentInActivePane(
  projectId: string,
  cwd: string,
  def: TerminalAgentDefinition,
  prompt: string | undefined
): Promise<LaunchAgentResult> {
  const paneId = useWorkspaceStore.getState().activePaneId
  if (!paneId) {
    return { success: false, error: 'No active pane' }
  }

  const project = useProjectStore.getState().projects.find((p) => p.id === projectId)

  return launchAgentInPane(paneId, projectId, cwd, def, prompt, {
    envVars: project?.envVars
  })
}
