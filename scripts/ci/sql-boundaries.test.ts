import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findSqlBoundaryViolations } from './sql-boundaries'

const roots: string[] = []

function tempRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'sql-boundaries-'))
  roots.push(root)
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content)
  }
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('sql-boundaries', () => {
  it('allows SQL in the owning modules', () => {
    const root = tempRepo({
      'src-tauri/src/routing/provider_cooldown.rs':
        'const SQL: &str = "SELECT * FROM provider_cooldown";\n',
      'src-tauri/src/bots/items/store.rs':
        'const SQL: &str = "INSERT INTO bot_item (id) VALUES (?1)";\n',
      'src-tauri/src/bots/mail/store.rs':
        'const SQL: &str = "UPDATE bot_mail SET status = ?1 WHERE id = ?2";\n',
      'src-tauri/src/bots/dispatch/store.rs':
        'const SQL: &str = "SELECT 1 FROM bot_dispatch_queue";\n'
    })
    expect(findSqlBoundaryViolations(root)).toEqual([])
  })

  it('skips migrations and test-only Rust files', () => {
    const sql = 'const SQL: &str = "SELECT * FROM bot_mail";\n'
    const root = tempRepo({
      'migrations/0001_init.rs': sql,
      'src-tauri/src/migrations/0002_backfill.rs': sql,
      'src-tauri/src/web/feature_tests.rs': sql,
      'src-tauri/src/web/tests.rs': sql,
      'src-tauri/src/test_harness/fixture.rs': sql
    })
    expect(findSqlBoundaryViolations(root)).toEqual([])
  })

  it('blocks direct SQL on protected tables outside the owning module', () => {
    const root = tempRepo({
      'src-tauri/src/web/bad.rs': [
        'fn read() {',
        '  let _ = "SELECT * FROM bot_mail WHERE id = ?1";',
        '}',
        'const COOLDOWN: &str = "UPDATE provider_cooldown SET until_ts = ?1";',
        'const ITEMS: &str = "DELETE FROM bot_item_event WHERE item_id = ?1";'
      ].join('\n')
    })
    expect(findSqlBoundaryViolations(root)).toEqual([
      {
        file: 'src-tauri/src/web/bad.rs',
        line: 2,
        table: 'bot_mail',
        owner: 'src-tauri/src/bots/ (items/store.rs, mail/store.rs, dispatch/store.rs)'
      },
      {
        file: 'src-tauri/src/web/bad.rs',
        line: 4,
        table: 'provider_cooldown',
        owner: 'src-tauri/src/routing/provider_cooldown.rs'
      },
      {
        file: 'src-tauri/src/web/bad.rs',
        line: 5,
        table: 'bot_item_event',
        owner: 'src-tauri/src/bots/ (items/store.rs, mail/store.rs, dispatch/store.rs)'
      }
    ])
  })
})
