// Progressive SQL boundary guard for the Rust host.
//   bun scripts/ci/sql-boundaries.ts [root]
// Protected tables may only be queried by their owning module. Migrations and
// tests are exempt so schema evolution and fixtures stay unblocked.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

export interface SqlBoundaryViolation {
  file: string
  line: number
  table: string
  owner: string
}

interface TableRule {
  tables: string[]
  allowedPrefixes: string[]
  owner: string
}

// Actual tables in the shared bot_items.sqlite schema, plus the plural names
// used in the item brief so a future rename cannot silently bypass the guard.
const RULES: TableRule[] = [
  {
    tables: ['provider_cooldown'],
    allowedPrefixes: ['src-tauri/src/routing/'],
    owner: 'src-tauri/src/routing/provider_cooldown.rs'
  },
  {
    tables: [
      'bot_item',
      'bot_items',
      'bot_item_event',
      'bot_item_events',
      'bot_mail',
      'bot_dispatch_queue',
      'bot_mail_queue'
    ],
    allowedPrefixes: ['src-tauri/src/bots/'],
    owner: 'src-tauri/src/bots/ (items/store.rs, mail/store.rs, dispatch/store.rs)'
  }
]

const TABLE_OWNERS = new Map<string, TableRule>()
for (const rule of RULES) {
  for (const table of rule.tables) TABLE_OWNERS.set(table, rule)
}

const TABLE_PATTERN = [...TABLE_OWNERS.keys()]
  .sort((a, b) => b.length - a.length)
  .map((table) => table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')

// Catch read/write/schema statements naming a protected table. FROM also
// covers DELETE FROM; INTO covers INSERT/REPLACE INTO.
const SQL_PATTERN = new RegExp(
  `\\b(?:FROM|JOIN|INTO|UPDATE(?:\\s+OR\\s+\\w+)?|CREATE\\s+TABLE(?:\\s+IF\\s+NOT\\s+EXISTS)?|ALTER\\s+TABLE|DROP\\s+TABLE|CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+\\w+\\s+ON)\\s+["'\`]?(${TABLE_PATTERN})\\b`,
  'gi'
)

const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'target', 'migrations', 'test_harness'])

function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

function isExemptFile(relativePath: string): boolean {
  const segments = relativePath.split('/')
  if (segments.some((segment) => SKIPPED_DIRS.has(segment))) return true
  const fileName = segments[segments.length - 1] ?? ''
  if (fileName === 'tests.rs' || fileName.endsWith('_tests.rs')) return true
  return !(fileName.endsWith('.rs') || fileName.endsWith('.sql'))
}

function isAllowedOwner(relativePath: string, rule: TableRule): boolean {
  return rule.allowedPrefixes.some(
    (prefix) => relativePath === prefix || relativePath.startsWith(prefix)
  )
}

export function findSqlBoundaryViolations(rootDir: string = process.cwd()): SqlBoundaryViolation[] {
  const root = resolve(rootDir)
  const violations: SqlBoundaryViolation[] = []

  const visit = (directory: string): void => {
    const entries = (() => {
      try {
        return readdirSync(directory, { withFileTypes: true })
      } catch {
        return null
      }
    })()
    if (!entries) return
    for (const entry of entries) {
      const fullPath = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        visit(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      const relativePath = toPosix(relative(root, fullPath))
      if (isExemptFile(relativePath)) continue
      const text = readFileSync(fullPath, 'utf8')
      for (const match of text.matchAll(SQL_PATTERN)) {
        const table = (match[1] ?? '').toLowerCase()
        const rule = TABLE_OWNERS.get(table)
        if (!rule || isAllowedOwner(relativePath, rule)) continue
        const line = text.slice(0, match.index ?? 0).split('\n').length
        violations.push({ file: relativePath, line, table, owner: rule.owner })
      }
    }
  }

  visit(root)
  return violations.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.table.localeCompare(b.table)
  )
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? process.cwd())
  const violations = findSqlBoundaryViolations(root)
  if (violations.length === 0) {
    console.log('sql-boundaries: ok')
    process.exit(0)
  }
  for (const violation of violations) {
    console.error(
      `${violation.file}:${violation.line}: direct SQL on protected table "${violation.table}" — reuse ${violation.owner} instead`
    )
  }
  console.error(`\nsql-boundaries: ${violations.length} violation(s) found`)
  process.exit(1)
}
