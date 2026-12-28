/**
 * Desktop directory-watch ownership.
 *
 * The desktop watcher manager keeps one host listener per normalized directory
 * path. Root, file-tree and open-editor callers share that listener without
 * stopping each other: each caller acquires/releases under its own stable
 * owner id, re-acquiring with the same owner is idempotent, and the host
 * listener stops only when the last owner releases. The owner travels through
 * the existing FilesystemApi method arity so the shared facade contract and
 * the Web implementation stay unchanged.
 */

export const ROOT_DIRECTORY_WATCH_OWNER = 'root'
export const EXPLORER_DIRECTORY_WATCH_OWNER = 'explorer'

export function editorDirectoryWatchOwner(filePath: string): string {
  return `editor:${filePath.replace(/\\/g, '/')}`
}

let currentOwner: string | null = null

export function withDirectoryWatchOwner<T>(owner: string, action: () => T): T {
  const previous = currentOwner
  currentOwner = owner
  try {
    return action()
  } finally {
    currentOwner = previous
  }
}

export function currentDirectoryWatchOwner(): string | null {
  return currentOwner
}
