import type { SymlinkResult } from '@shared/types/worktree.types'
import { logFrontendError } from '@/lib/log-api'
import { worktreeApi } from '@/lib/worktree-api'

export type SymlinkSetupOutcome =
  | { status: 'none' }
  | { status: 'ok'; created: number; skipped: number; failed: number }
  | { status: 'warnings'; created: number; skipped: number; failed: number }
  | { status: 'issues' }
  | { status: 'threw' }

function countSymlinkStatuses(results: SymlinkResult[]): {
  created: number
  skipped: number
  failed: number
} {
  let created = 0
  let skipped = 0
  let failed = 0
  for (const result of results) {
    if (result.status === 'created') created += 1
    else if (result.status === 'skipped') skipped += 1
    else if (result.status === 'failed') failed += 1
  }
  return { created, skipped, failed }
}

/**
 * Run the post-create symlink setup shared by the New Worktree dialog and the
 * shell worktree switcher. Non-blocking: the worktree already exists, so a
 * failed link, a rejected result or a throw is classified and logged (never
 * with the branch name or worktree path) instead of propagating.
 */
export async function setupWorktreeSymlinks(options: {
  projectPath: string
  worktreePath: string
  symlinkDirs: string[]
  source: string
}): Promise<SymlinkSetupOutcome> {
  const { projectPath, worktreePath, symlinkDirs, source } = options
  if (symlinkDirs.length === 0) return { status: 'none' }
  try {
    const result = await worktreeApi.createSymlinks(projectPath, worktreePath, symlinkDirs)
    if (!result.success || !result.data) {
      void logFrontendError({
        level: 'warn',
        source,
        message: `[worktree-symlinks] symlink setup failed code=${result.success ? 'UNKNOWN' : result.code}`
      })
      return { status: 'issues' }
    }
    const counts = countSymlinkStatuses(result.data)
    if (counts.failed > 0) {
      void logFrontendError({
        level: 'warn',
        source,
        message: `[worktree-symlinks] symlink setup partial: created=${counts.created} skipped=${counts.skipped} failed=${counts.failed}`
      })
      return { status: 'warnings', ...counts }
    }
    return { status: 'ok', ...counts }
  } catch {
    void logFrontendError({
      level: 'warn',
      source,
      message: '[worktree-symlinks] symlink setup threw code=UNKNOWN'
    })
    return { status: 'threw' }
  }
}
