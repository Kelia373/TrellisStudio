// Decides which PR Validation jobs a pull request needs.
//
// A pull_request checkout is GitHub's synthetic merge commit: its first parent
// is the current base branch tip and its second parent is the PR head. Comparing
// the event's base SHA instead would mix in every PR merged since the branch was
// created. We require both parents and diff HEAD^1..HEAD; any anomaly falls back
// to the conservative full run.
//
// The filter is bidirectional:
//   - frontend-only changes skip the Rust jobs and keep the frontend tests;
//   - changes strictly inside the backend persistence/sink Rust modules skip
//     the frontend matrix and run only the parity-checklist contract test that
//     reads those files;
//   - shared contracts, parity inputs, lockfiles, workflows, CI scripts, mixed
//     paths and unknown paths force both sides to run.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'

export type ChangeMode = 'full' | 'frontend-only' | 'targeted-backend'

export interface ChangePlan {
  mode: ChangeMode
  full: boolean
  rust: boolean
  testMatrix: boolean
  webBuild: boolean
  parityChecklist: boolean
  reason: string
  files: string[]
  baseSha: string | null
}

export interface PullRequestDiff {
  files: string[]
  baseSha: string
}

export type GitRunner = (args: readonly string[]) => string

const FORCED_FULL: ReadonlyArray<{ label: string; matches: (file: string) => boolean }> = [
  {
    label: 'crates/troupe-protocol/**',
    matches: (file) => file.startsWith('crates/troupe-protocol/')
  },
  { label: 'tools/parity/**', matches: (file) => file.startsWith('tools/parity/') },
  { label: 'scripts/protocol/**', matches: (file) => file.startsWith('scripts/protocol/') },
  { label: 'src/shared/**', matches: (file) => file.startsWith('src/shared/') },
  { label: 'OpenAPI spec files', matches: isOpenApiPath },
  { label: 'package.json', matches: (file) => file === 'package.json' },
  { label: 'bun.lock', matches: (file) => file === 'bun.lock' },
  { label: 'Cargo.toml', matches: (file) => /(?:^|\/)Cargo\.toml$/.test(file) },
  { label: 'Cargo.lock', matches: (file) => /(?:^|\/)Cargo\.lock$/.test(file) },
  { label: '.github/workflows/**', matches: (file) => file.startsWith('.github/workflows/') },
  { label: 'scripts/ci/**', matches: (file) => file.startsWith('scripts/ci/') }
]

const FRONTEND_PATH = /^(?:src\/renderer|design-system|tests\/e2e|tests\/sw|public)\//

const RUST_RELEVANT: readonly RegExp[] = [
  /^src-tauri\//,
  /^\.cargo\//,
  /^rust-toolchain(?:\.toml)?$/,
  /(?:^|\/)(?:rust-toolchain|rustfmt|clippy)\.toml$/,
  /(?:^|\/)rust-toolchain$/,
  /^canvas\/figcraft\.pin$/,
  /^scripts\/canvas\//,
  /^scripts\/check-server-no-gui-libs\.sh$/
]

// The only backend change set allowed to skip the frontend matrix. The
// parity-checklist contract test reads these files directly.
const TARGETED_BACKEND: readonly RegExp[] = [
  /^src-tauri\/src\/acp\/session_persistence\/(?:.+\/)?[^/]+\.rs$/,
  /^src-tauri\/src\/web\/sink\/(?:.+\/)?[^/]+\.rs$/
]

function isOpenApiPath(file: string): boolean {
  if (file.startsWith('src-tauri/src/web/openapi/')) return true
  return /(?:^|\/)(?:openapi|swagger)(?:[._-][^/]*)?\.(?:json|ya?ml)$/i.test(file)
}

function normalizePath(file: string): string {
  return file.replaceAll('\\', '/').replace(/^\.\//, '')
}

function isForcedFull(file: string): string | null {
  return FORCED_FULL.find((entry) => entry.matches(file))?.label ?? null
}

function isFrontendPath(file: string): boolean {
  return FRONTEND_PATH.test(file)
}

function isRustRelevantPath(file: string): boolean {
  return RUST_RELEVANT.some((pattern) => pattern.test(file))
}

function isTargetedBackendPath(file: string): boolean {
  return TARGETED_BACKEND.some((pattern) => pattern.test(file))
}

function fullPlan(
  reason: string,
  files: readonly string[] = [],
  baseSha: string | null = null
): ChangePlan {
  return {
    mode: 'full',
    full: true,
    rust: true,
    testMatrix: true,
    webBuild: true,
    parityChecklist: false,
    reason,
    files: [...files],
    baseSha
  }
}

/** Classifies a pull request's exact net changed file set. */
export function classifyPullRequest(
  changedFiles: readonly string[],
  baseSha: string | null = null
): ChangePlan {
  const files = changedFiles.map(normalizePath).filter(Boolean)

  const forced = files.find((file) => isForcedFull(file) !== null)
  if (forced) {
    return fullPlan(`forced full run: ${forced} (${isForcedFull(forced)})`, files, baseSha)
  }
  if (files.length === 0) {
    return fullPlan('empty change set; conservative full run', files, baseSha)
  }

  if (files.every(isTargetedBackendPath)) {
    return {
      mode: 'targeted-backend',
      full: false,
      rust: true,
      testMatrix: false,
      webBuild: false,
      parityChecklist: true,
      reason: 'strictly backend persistence/sink Rust changes; run parity-checklist contract guard',
      files,
      baseSha
    }
  }

  if (files.every(isFrontendPath)) {
    return {
      mode: 'frontend-only',
      full: false,
      rust: false,
      testMatrix: true,
      webBuild: true,
      parityChecklist: false,
      reason: 'frontend-only changes; skip Rust jobs and keep frontend tests and web build',
      files,
      baseSha
    }
  }

  const hasFrontend = files.some(isFrontendPath)
  const hasRust = files.some(isRustRelevantPath)
  if (hasFrontend && hasRust) {
    return fullPlan('mixed frontend and Rust changes; conservative full run', files, baseSha)
  }
  if (files.every(isRustRelevantPath)) {
    return fullPlan(
      'Rust changes outside targeted backend modules; conservative full run',
      files,
      baseSha
    )
  }
  return fullPlan('unrecognized or mixed paths; conservative full run', files, baseSha)
}

function defaultGit(args: readonly string[]): string {
  const result = spawnSync('git', [...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed (${result.status}): ${result.stderr?.trim() ?? ''}`
    )
  }
  return result.stdout
}

/**
 * Resolves the exact net diff of a pull_request synthetic merge commit.
 * Returns null when HEAD is not a two-parent merge or git fails.
 */
export function resolvePullRequestDiff(
  git: GitRunner = defaultGit,
  log: (message: string) => void = console.log
): PullRequestDiff | null {
  const started = Date.now()
  try {
    // Both parents must exist: HEAD^1 is the base tip, HEAD^2 the PR head.
    git(['rev-parse', '--verify', '--quiet', 'HEAD^1^{commit}'])
    git(['rev-parse', '--verify', '--quiet', 'HEAD^2^{commit}'])
    const [head, ...parents] = git(['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/)
    if (!head || parents.length !== 2) {
      throw new Error(
        `HEAD must be a synthetic merge commit with two parents, found ${parents.length}`
      )
    }
    const [baseSha] = parents
    // -z plus quotePath=false keeps non-ASCII names literal. --no-renames emits
    // both sides of a rename, so an old path cannot escape path classification.
    const raw = git([
      '-c',
      'core.quotePath=false',
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      'HEAD^1',
      'HEAD'
    ])
    const files = raw.split('\0').filter(Boolean)
    log(
      `[changes] git diff HEAD^1..HEAD finished in ${Date.now() - started}ms (${files.length} files, base ${baseSha})`
    )
    return { files, baseSha }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`[changes] pull_request diff fallback to full run: ${message}`)
    return null
  }
}

/** Resolves the plan for any GitHub event; only pull_request may be narrowed. */
export function resolvePlanForEvent(
  event: string,
  git: GitRunner = defaultGit,
  log: (message: string) => void = console.log
): { plan: ChangePlan; diff: PullRequestDiff | null } {
  if (event !== 'pull_request') {
    return { plan: fullPlan(`${event || 'unknown'} event runs full regression`), diff: null }
  }
  const diff = resolvePullRequestDiff(git, log)
  if (!diff) {
    return {
      plan: fullPlan('pull_request synthetic merge or git diff unavailable; conservative full run'),
      diff: null
    }
  }
  return { plan: classifyPullRequest(diff.files, diff.baseSha), diff }
}

if (import.meta.main) {
  const started = Date.now()
  const event = process.env.GITHUB_EVENT_NAME ?? ''
  const args = process.argv.slice(2)
  const filesFromIndex = args.indexOf('--files-from')
  let changedFiles: string[] | null = null
  if (filesFromIndex >= 0) {
    const filesPath = args[filesFromIndex + 1]
    if (!filesPath) {
      console.error('usage: bun scripts/ci/changes.ts [--files-from <newline-separated-paths>]')
      process.exit(2)
    }
    changedFiles = readFileSync(filesPath, 'utf8').split(/\r?\n/).filter(Boolean)
  }
  const plan =
    event === 'pull_request' && changedFiles
      ? classifyPullRequest(changedFiles)
      : resolvePlanForEvent(event).plan
  const outputs: Record<string, string> = {
    mode: plan.mode,
    full: String(plan.full),
    rust: String(plan.rust),
    test_matrix: String(plan.testMatrix),
    web_build: String(plan.webBuild),
    parity_checklist: String(plan.parityChecklist),
    changed_files: String(plan.files.length),
    reason: plan.reason.replace(/[\r\n]+/g, ' ')
  }

  console.log(
    `[changes] event=${event || 'unknown'} mode=${plan.mode} rust=${plan.rust} test_matrix=${plan.testMatrix} web_build=${plan.webBuild} parity_checklist=${plan.parityChecklist} files=${plan.files.length}`
  )
  for (const file of plan.files) console.log(`[changes]   ${file}`)
  console.log(`[changes] reason: ${plan.reason}`)
  console.log(`[changes] finished in ${Date.now() - started}ms`)

  const outputPath = process.env.GITHUB_OUTPUT
  if (outputPath) {
    appendFileSync(
      outputPath,
      Object.entries(outputs)
        .map(([key, value]) => `${key}=${value}\n`)
        .join('')
    )
  }
}
