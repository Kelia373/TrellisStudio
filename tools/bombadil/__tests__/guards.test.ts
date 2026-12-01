import { expect, test } from 'bun:test'
import { validatePort } from '../ports'
import { checkGhAuthIsolated } from '../run'

test('port boundary rejects unsafe and malformed ports', () => {
  for (const port of [8080, 8189, 8200, NaN, 8190.5]) {
    expect(() => validatePort(port)).toThrow('refusing port')
  }
  for (const port of [8190, 8196, 8197, 8199]) expect(() => validatePort(port)).not.toThrow()
})

test('GitHub guard refuses missing configuration and missing gh', () => {
  expect(() => checkGhAuthIsolated({ PATH: '' })).toThrow()
  expect(() => checkGhAuthIsolated({ GH_CONFIG_DIR: '/tmp', PATH: '' })).toThrow('gh is missing')
})
