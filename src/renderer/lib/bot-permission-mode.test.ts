import { describe, expect, it, vi } from 'vitest'
import type { SessionModeState } from '@/lib/acp-api'
import { applyBotPermissionMode, pickBotPermissionMode } from './bot-permission-mode'

function modes(
  currentModeId: string,
  ...available: Array<string | [string, string, string?]>
): SessionModeState {
  return {
    currentModeId,
    availableModes: available.map((entry) =>
      typeof entry === 'string'
        ? { id: entry, name: entry }
        : { id: entry[0], name: entry[1], description: entry[2] }
    )
  }
}

describe('pickBotPermissionMode', () => {
  it('never overrides the chat for same-as-chat', () => {
    expect(pickBotPermissionMode('same-as-chat', modes('default', 'default', 'yolo'))).toBeNull()
  })

  it('picks the ask-for-approval mode for ask', () => {
    expect(
      pickBotPermissionMode(
        'ask',
        modes('bypassPermissions', 'bypassPermissions', 'default', 'plan')
      )
    ).toEqual({ modeId: 'default', policy: 'ask' })
    expect(pickBotPermissionMode('ask', modes('yolo', 'yolo', 'standard'))).toEqual({
      modeId: 'standard',
      policy: 'ask'
    })
  })

  it('picks the auto-approve mode for full-access, preferring the strongest match', () => {
    expect(
      pickBotPermissionMode(
        'full-access',
        modes('default', 'default', 'acceptEdits', 'dontAsk', 'bypassPermissions')
      )
    ).toEqual({ modeId: 'bypassPermissions', policy: 'full-access' })
    expect(pickBotPermissionMode('full-access', modes('standard', 'standard', 'yolo'))).toEqual({
      modeId: 'yolo',
      policy: 'full-access'
    })
    expect(pickBotPermissionMode('full-access', modes('default', 'default', 'dontAsk'))).toEqual({
      modeId: 'dontAsk',
      policy: 'full-access'
    })
  })

  it('prefers bypass over dont-ask when Command Code advertises both', () => {
    expect(
      pickBotPermissionMode(
        'full-access',
        modes('default', 'default', 'dont-ask', 'bypass', 'bypassPermission')
      )
    ).toEqual({ modeId: 'bypass', policy: 'full-access' })
    expect(
      pickBotPermissionMode(
        'full-access',
        modes('default', 'default', 'dont-ask', 'bypassPermission')
      )
    ).toEqual({ modeId: 'bypassPermission', policy: 'full-access' })
  })

  it('matches Antigravity-style mode names and descriptions when the ids differ', () => {
    expect(
      pickBotPermissionMode(
        'ask',
        modes('turbo', ['turbo', 'Turbo'], ['review', 'Default permission prompt flow'])
      )
    ).toEqual({ modeId: 'review', policy: 'ask' })
    expect(
      pickBotPermissionMode(
        'full-access',
        modes('review', ['review', 'Draft'], ['auto', 'YOLO', 'Auto-approve all tools'])
      )
    ).toEqual({ modeId: 'auto', policy: 'full-access' })
  })

  it('is a quiet no-op when the agent advertises no matching mode', () => {
    expect(pickBotPermissionMode('ask', modes('plan', 'plan'))).toBeNull()
    expect(pickBotPermissionMode('full-access', modes('plan', 'plan'))).toBeNull()
    expect(pickBotPermissionMode('ask', null)).toBeNull()
  })
})

describe('applyBotPermissionMode', () => {
  it('does nothing when the session is already on the picked mode', async () => {
    const setMode = vi.fn(async () => undefined)
    await expect(
      applyBotPermissionMode(setMode, 'sess-1', 'ask', modes('default', 'default', 'yolo'))
    ).resolves.toEqual({ modeId: 'default', policy: 'ask' })
    expect(setMode).not.toHaveBeenCalled()
  })

  it('calls setMode for the mapped bot policy', async () => {
    const setMode = vi.fn(async () => undefined)
    await expect(
      applyBotPermissionMode(setMode, 'sess-1', 'full-access', modes('default', 'default', 'yolo'))
    ).resolves.toEqual({ modeId: 'yolo', policy: 'full-access' })
    expect(setMode).toHaveBeenCalledWith('sess-1', 'yolo')
  })

  it('does not call setMode for same-as-chat or missing modes', async () => {
    const setMode = vi.fn(async () => undefined)
    await expect(
      applyBotPermissionMode(setMode, 'sess-1', 'same-as-chat', modes('default', 'default', 'yolo'))
    ).resolves.toBeNull()
    await expect(applyBotPermissionMode(setMode, 'sess-1', 'ask', undefined)).resolves.toBeNull()
    expect(setMode).not.toHaveBeenCalled()
  })
})
