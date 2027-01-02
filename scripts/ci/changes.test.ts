import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// Real changed-file sets from PRs #93-#98. The baseline bug compared the stale
// pull_request.base.sha and mixed #94's Rust files into #93; these fixtures pin
// the exact net diff classification.
const PR_93_FILES = [
  'src/renderer/components/__tests__/item274-pwa-web-entries-and-shortcuts.integration.test.tsx',
  'src/renderer/components/agents/AgentLauncher.tsx',
  'src/renderer/components/agents/launcher/banners.tsx',
  'src/renderer/components/bots/BotContextMenu.tsx',
  'src/renderer/components/bots/BotHomePanel.test.tsx',
  'src/renderer/components/bots/BotHomePanel.tsx',
  'src/renderer/components/bots/BotSettingsPanel.test.tsx',
  'src/renderer/components/bots/GroupHomePanel.test.tsx',
  'src/renderer/components/bots/GroupHomePanel.tsx',
  'src/renderer/components/bots/bot-settings/general-section.tsx',
  'src/renderer/components/bots/bot-settings/memory-section.tsx',
  'src/renderer/components/bots/home-item-action-lock.test.tsx',
  'src/renderer/components/bots/home/HomeAutomationsSection.tsx',
  'src/renderer/components/bots/home/HomeItemDetailView.tsx',
  'src/renderer/components/bots/home/HomeItemRow.tsx',
  'src/renderer/components/chat/chat-agent-prose.tsx',
  'src/renderer/components/chat/chat-link-action-popover.test.tsx',
  'src/renderer/components/settings/AcpAgentsSettings.tsx',
  'src/renderer/components/shell/rail/RailProjectChats.test.tsx',
  'src/renderer/components/shell/rail/rail-chat-menu.tsx',
  'src/renderer/components/sidebar/BotsSection.test.tsx',
  'src/renderer/hooks/use-keyboard-shortcuts.ts',
  'src/renderer/hooks/use-worktree-shortcuts.ts',
  'src/renderer/layouts/WorkspaceLayout.mobile.test.tsx',
  'src/renderer/layouts/workspace-layout/use-shortcut-labels.ts',
  'src/renderer/layouts/workspace-layout/use-workspace-keyboard.ts',
  'src/renderer/lib/editor-save.ts',
  'src/renderer/lib/i18n/zh-cn/tools-panels.ts',
  'src/renderer/pages/BotSettings.test.tsx',
  'src/renderer/stores/acp-store/transcript-window.test.ts',
  'src/renderer/stores/keyboard-shortcuts-store.ts',
  'tools/parity/vectors/out/manifest.json'
]

const PR_94_FILES = [
  'src-tauri/src/test_harness/item274_standalone_loop_tests.rs',
  'src-tauri/src/test_harness/mod.rs',
  'src/renderer/lib/__tests__/tauri-filesystem-api.web.test.ts',
  'src/renderer/lib/tauri-filesystem-api.ts',
  'src/renderer/lib/web-content-search.ts'
]

const PR_95_FILES = [
  'src-tauri/src/acp/session_persistence/mod.rs',
  'src-tauri/src/acp/session_persistence/writer.rs',
  'src-tauri/src/web/sink/epoch_tests.rs',
  'src-tauri/src/web/sink/session_log.rs',
  'src-tauri/src/web/sink/tests.rs'
]

const PR_96_FILES = [
  'src/renderer/components/chat/ChatInputBar.tsx',
  'src/renderer/components/chat/use-composer-attachments.test.ts',
  'src/renderer/components/chat/use-composer-attachments.ts',
  'src/renderer/components/chat/web-image-compression.integration.test.tsx',
  'src/renderer/lib/composer-attachments-io.test.ts',
  'src/renderer/lib/composer-attachments-io.ts'
]

const PR_97_FILES = [
  'src/renderer/components/browser/BrowserControls.test.tsx',
  'src/renderer/components/chat/AgentChatPanel.test.tsx'
]

const PR_98_FILES = ['src/renderer/components/automations/bot-workspace-approval-review.test.tsx']

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHANGES_SCRIPT = join(ROOT, 'scripts', 'ci', 'changes.ts')
const tempDirs: string[] = []

const FULL_SWITCHES = {
  mode: 'full',
  full: true,
  rust: true,
  testMatrix: true,
  webBuild: true,
  parityChecklist: false
}

const FRONTEND_SWITCHES = {
  mode: 'frontend-only',
  full: false,
  rust: false,
  testMatrix: true,
  webBuild: true,
  parityChecklist: false
}

const TARGETED_SWITCHES = {
  mode: 'targeted-backend',
  full: false,
  rust: true,
  testMatrix: false,
  webBuild: false,
  parityChecklist: true
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeRepoFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

const GIT_IDENT_ENV = {
  GIT_AUTHOR_NAME: 'CI',
  GIT_AUTHOR_EMAIL: 'ci@example.com',
  GIT_COMMITTER_NAME: 'CI',
  GIT_COMMITTER_EMAIL: 'ci@example.com'
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...GIT_IDENT_ENV, GIT_TERMINAL_PROMPT: '0' }
  })
}

function commit(cwd: string, message: string): void {
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-m', message)
}

function initRepo(): string {
  const repo = tempDir('changes-git-')
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'core.autocrlf', 'false')
  writeRepoFile(repo, 'README.md', 'base\n')
  writeRepoFile(repo, 'src/renderer/old.ts', 'old\n')
  writeRepoFile(repo, 'src/renderer/deleted.ts', 'deleted\n')
  commit(repo, 'base')
  return repo
}

interface CliResult {
  outputs: Record<string, string>
  stdout: string
}

function runCli(options: { files?: string[]; event?: string; cwd?: string }): CliResult {
  const dir = tempDir('changes-cli-')
  const outputPath = join(dir, 'github-output.txt')
  writeFileSync(outputPath, '')
  const args = [CHANGES_SCRIPT]
  if (options.files) {
    const filesPath = join(dir, 'files.txt')
    writeFileSync(filesPath, `${options.files.join('\n')}\n`)
    args.push('--files-from', filesPath)
  }
  const stdout = execFileSync(process.execPath, args, {
    cwd: options.cwd ?? ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: options.event ?? 'pull_request',
      GITHUB_OUTPUT: outputPath
    }
  })
  const outputs = Object.fromEntries(
    readFileSync(outputPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const separator = line.indexOf('=')
        return [line.slice(0, separator), line.slice(separator + 1)]
      })
  )
  return { outputs, stdout }
}

function switches(outputs: Record<string, string>) {
  return {
    mode: outputs.mode,
    full: outputs.full === 'true',
    rust: outputs.rust === 'true',
    testMatrix: outputs.test_matrix === 'true',
    webBuild: outputs.web_build === 'true',
    parityChecklist: outputs.parity_checklist === 'true'
  }
}

describe('historical PR replay', () => {
  it('PR #93 forces both sides because it carries a tools/parity manifest', () => {
    const { outputs, stdout } = runCli({ files: PR_93_FILES })
    expect(switches(outputs)).toEqual(FULL_SWITCHES)
    expect(outputs.reason).toContain('tools/parity/**')
    expect(stdout).not.toContain('src-tauri/src/test_harness')
  })

  it('PR #94 is mixed frontend + src-tauri and forces both sides', () => {
    expect(switches(runCli({ files: PR_94_FILES }).outputs)).toEqual(FULL_SWITCHES)
  })

  it('PR #95 runs the targeted backend fast path plus parity-checklist', () => {
    expect(switches(runCli({ files: PR_95_FILES }).outputs)).toEqual(TARGETED_SWITCHES)
  })

  it('PR #96, #97 and #98 are frontend-only and skip Rust jobs', () => {
    for (const files of [PR_96_FILES, PR_97_FILES, PR_98_FILES]) {
      expect(switches(runCli({ files }).outputs)).toEqual(FRONTEND_SWITCHES)
    }
  })
})

describe('path classification boundaries', () => {
  const forcedCases: Array<[string, string]> = [
    ['protocol crate', 'crates/troupe-protocol/src/lib.rs'],
    ['parity tools', 'tools/parity/vectors/out/manifest.json'],
    ['protocol scripts', 'scripts/protocol/gen-ts.mjs'],
    ['shared contracts', 'src/shared/types/web-protocol.types.ts'],
    ['OpenAPI spec file', 'docs/openapi.yaml'],
    ['OpenAPI router source', 'src-tauri/src/web/openapi/document.rs'],
    ['package.json', 'package.json'],
    ['bun.lock', 'bun.lock'],
    ['root Cargo.toml', 'Cargo.toml'],
    ['nested Cargo.lock', 'src-tauri/Cargo.lock'],
    ['workflow file', '.github/workflows/e2e.yml'],
    ['CI script', 'scripts/ci/changes.ts']
  ]

  it.each(forcedCases)('forces both sides for %s', (_label, path) => {
    expect(switches(runCli({ files: [path] }).outputs)).toEqual(FULL_SWITCHES)
  })

  it('forces both sides for a mixed frontend + targeted backend change', () => {
    const { outputs } = runCli({
      files: ['src/renderer/lib/foo.ts', 'src-tauri/src/web/sink/session_log.rs']
    })
    expect(switches(outputs)).toEqual(FULL_SWITCHES)
    expect(outputs.reason).toContain('mixed')
  })

  it('forces both sides for unknown paths and backend paths outside targeted modules', () => {
    for (const files of [
      ['README.md'],
      ['src-tauri/src/web/sink.rs'],
      ['src-tauri/src/web/sink/notes.md'],
      ['src-tauri/src/acp/manager/mod.rs'],
      []
    ]) {
      expect(switches(runCli({ files }).outputs)).toEqual(FULL_SWITCHES)
    }
  })

  it('keeps both targeted backend directories on the fast path, including nested .rs files', () => {
    expect(
      switches(
        runCli({
          files: [
            'src-tauri/src/acp/session_persistence/mod.rs',
            'src-tauri/src/acp/session_persistence/nested/writer.rs',
            'src-tauri/src/web/sink/session_log.rs'
          ]
        }).outputs
      )
    ).toEqual(TARGETED_SWITCHES)
  })

  it('recognizes frontend display paths beyond src/renderer', () => {
    expect(
      switches(
        runCli({
          files: ['design-system/src/App.test.tsx', 'tests/e2e/helper.test.ts']
        }).outputs
      )
    ).toEqual(FRONTEND_SWITCHES)
  })
})

describe('event handling', () => {
  it('uses HEAD^1..HEAD and excludes Rust changes already on the base branch', () => {
    const repo = initRepo()
    git(repo, 'checkout', '-b', 'feature')
    writeRepoFile(repo, 'src/renderer/feature.ts', 'feature\n')
    commit(repo, 'frontend feature')
    git(repo, 'checkout', 'main')
    writeRepoFile(repo, 'src-tauri/src/test_harness/mod.rs', 'rust\n')
    commit(repo, 'rust change already on main')
    git(repo, 'merge', '--no-ff', 'feature', '-m', 'merge feature')

    const { outputs, stdout } = runCli({ cwd: repo })
    expect(switches(outputs)).toEqual(FRONTEND_SWITCHES)
    expect(outputs.changed_files).toBe('1')
    expect(stdout).toContain('src/renderer/feature.ts')
    expect(stdout).not.toContain('src-tauri/src/test_harness')
  })

  it('covers deletions and renames in the pull_request net diff', () => {
    const repo = initRepo()
    git(repo, 'checkout', '-b', 'rename')
    git(repo, 'mv', 'src/renderer/old.ts', 'src/renderer/new.ts')
    git(repo, 'rm', 'src/renderer/deleted.ts')
    commit(repo, 'rename and delete')
    git(repo, 'checkout', 'main')
    git(repo, 'merge', '--no-ff', 'rename', '-m', 'merge rename')

    const { outputs, stdout } = runCli({ cwd: repo })
    expect(switches(outputs)).toEqual(FRONTEND_SWITCHES)
    expect(outputs.changed_files).toBe('3')
    expect(stdout).toContain('src/renderer/old.ts')
    expect(stdout).toContain('src/renderer/new.ts')
    expect(stdout).toContain('src/renderer/deleted.ts')
  })

  it('falls back to full runs for a single-parent HEAD or a git failure', () => {
    const repo = initRepo()
    git(repo, 'checkout', '-b', 'feature')
    writeRepoFile(repo, 'src/renderer/feature.ts', 'feature\n')
    commit(repo, 'frontend feature')

    const singleParent = runCli({ cwd: repo })
    expect(switches(singleParent.outputs)).toEqual(FULL_SWITCHES)
    expect(singleParent.stdout).toContain('fallback to full run')

    const missingGit = tempDir('changes-nogit-')
    const noGit = runCli({ cwd: missingGit })
    expect(switches(noGit.outputs)).toEqual(FULL_SWITCHES)
    expect(noGit.stdout).toContain('fallback to full run')
  })

  const fullCases: Array<[string, string]> = [
    ['push (main)', 'push'],
    ['push (v* tag)', 'push'],
    ['workflow_dispatch', 'workflow_dispatch'],
    ['schedule', 'schedule']
  ]

  it.each(fullCases)('runs full regression for %s without consulting a diff', (_label, event) => {
    const { outputs, stdout } = runCli({ event })
    expect(switches(outputs)).toEqual(FULL_SWITCHES)
    expect(stdout).not.toContain('git diff')
  })
})

describe('8-way frontend test sharding', () => {
  it('plans eight non-empty, mutually exclusive shards whose union is every test file', () => {
    const out = tempDir('shard-plan-')
    const listed = execFileSync(process.execPath, ['scripts/ci/test-files.ts'], {
      cwd: ROOT,
      encoding: 'utf8'
    })
      .split(/\r?\n/)
      .filter(Boolean)
    execFileSync(
      process.execPath,
      ['scripts/ci/shard.ts', '--all', '8', out, 'scripts/ci/test-timings.json'],
      { cwd: ROOT, encoding: 'utf8' }
    )

    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as {
      shardCount: number
      fileCount: number
      shards: Array<{ shard: number; files: number; predictedMs: number }>
    }
    const shards = Array.from({ length: 8 }, (_, index) =>
      readFileSync(join(out, `shard-${index + 1}`, 'files.txt'), 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
    )
    const flattened = shards.flat()

    expect(manifest.shardCount).toBe(8)
    expect(manifest.fileCount).toBe(listed.length)
    expect(manifest.shards).toHaveLength(8)
    expect(shards.every((shard) => shard.length > 0)).toBe(true)
    expect(flattened).toHaveLength(listed.length)
    expect(new Set(flattened).size).toBe(listed.length)
    expect([...flattened].sort()).toEqual([...listed].sort())
  })
})
