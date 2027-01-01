/**
 * Active-state protection rules for tiered panel mounting (Item #269).
 *
 * Cold unmount is only allowed when nothing live would be lost. These pure
 * helpers classify terminal / editor / chat state into stable signatures that
 * the workspace and pane tier hooks subscribe to without re-rendering on
 * unrelated stream output.
 */

import { fileNeedsAttention } from '@/lib/editor-file-attention'
import { hasPendingEditorContent } from '@/lib/editor-pending-content'
import type { EditorFileState } from '@/stores/editor-store'
import type { WorkspaceState } from '@/stores/workspace-store/types'
import type { Terminal } from '@/types/project'
import type { PaneNode } from '@/types/workspace.types'

export function parseProtectionSignature(signature: string): Set<string> {
  if (!signature) return new Set()
  return new Set(signature.split(',').filter(Boolean))
}

/** A terminal with a live PTY (or still marked running) must never be force-unmounted. */
export function isProtectedTerminal(terminal: Pick<Terminal, 'ptyId' | 'healthStatus'>): boolean {
  return Boolean(terminal.ptyId) || terminal.healthStatus === 'running'
}

export function terminalProtectionSignature(terminals: readonly Terminal[] | undefined): string {
  if (!terminals || terminals.length === 0) return ''
  const ids: string[] = []
  for (const terminal of terminals) {
    if (isProtectedTerminal(terminal)) ids.push(terminal.id)
  }
  ids.sort()
  return ids.join(',')
}

/** Dirty buffers, draft conflicts and pending debounced edits are unsaved work. */
export function isProtectedEditorFile(
  filePath: string,
  file: EditorFileState | undefined
): boolean {
  return fileNeedsAttention(file) || hasPendingEditorContent(filePath)
}

export function editorProtectionSignature(
  openFiles: Map<string, EditorFileState> | undefined
): string {
  if (!openFiles || typeof openFiles.forEach !== 'function') return ''
  const paths: string[] = []
  openFiles.forEach((file, filePath) => {
    if (isProtectedEditorFile(filePath, file)) paths.push(filePath)
  })
  paths.sort()
  return paths.join(',')
}

function leafNodes(node: PaneNode | undefined): PaneNode[] {
  if (!node) return []
  if (node.type === 'leaf') return [node]
  return node.children.flatMap((child) => leafNodes(child))
}

/**
 * Project trees (active or parked) that contain protected work and therefore
 * stay mounted warm even when they fall out of the recent-project window.
 */
export function collectProtectedProjectIds(
  workspace: Pick<WorkspaceState, 'activeProjectId' | 'root' | 'parkedTrees'>,
  protectedTerminalIds: ReadonlySet<string>,
  dirtyEditorPaths: ReadonlySet<string>,
  protectedSessionIds: ReadonlySet<string>
): Set<string> {
  const protectedProjects = new Set<string>()
  if (
    protectedTerminalIds.size === 0 &&
    dirtyEditorPaths.size === 0 &&
    protectedSessionIds.size === 0
  ) {
    return protectedProjects
  }
  const trees: Array<{ projectId: string; root: PaneNode }> = [
    { projectId: workspace.activeProjectId, root: workspace.root }
  ]
  for (const [projectId, tree] of Object.entries(workspace.parkedTrees ?? {})) {
    trees.push({ projectId, root: tree.root })
  }
  for (const { projectId, root } of trees) {
    if (!projectId) continue
    let protectedTree = false
    for (const leaf of leafNodes(root)) {
      if (leaf.type !== 'leaf') continue
      for (const tab of leaf.tabs) {
        if (tab.type === 'terminal' && protectedTerminalIds.has(tab.terminalId)) {
          protectedTree = true
          break
        }
        if (tab.type === 'editor' && dirtyEditorPaths.has(tab.filePath)) {
          protectedTree = true
          break
        }
        if (tab.type === 'agent-chat' && protectedSessionIds.has(tab.sessionId)) {
          protectedTree = true
          break
        }
      }
      if (protectedTree) break
    }
    if (protectedTree) protectedProjects.add(projectId)
  }
  return protectedProjects
}
