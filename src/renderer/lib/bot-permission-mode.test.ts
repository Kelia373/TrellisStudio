import { describe, expect, it, vi } from 'vitest'
import type { SessionModeState } from '@/lib/acp-api'
import {
  HOST_ACCEPT_EDITS_MODE_ID,
  HOST_ASK_MODE_ID,
  HOST_FULL_ACCESS_MODE_ID
} from '@/lib/agents/permission-tiers'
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

  it('picks the auto-accept-file-edits mode for accept-edits', () => {
    expect(
      pickBotPermissionMode(
        'accept-edits',
        modes('default', 'default', 'acceptEdits', 'bypassPermissions')
      )
    ).toEqual({ modeId: 'acceptEdits', policy: 'accept-edits' })
    expect(
      pickBotPermissionMode('accept-edits', modes('standard', 'standard', 'autoEdit'))
    ).toEqual({ modeId: 'autoEdit', policy: 'accept-edits' })
    expect(
      pickBotPermissionMode(
        'accept-edits',
        modes('turbo', ['turbo', 'Turbo'], ['edits', 'Accept edits', 'Auto-accept file edits'])
      )
    ).toEqual({ modeId: 'edits', policy: 'accept-edits' })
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

  it('matches Antigravity-style ask mode names, but never guesses full-access from description or auto', () => {
    expect(
      pickBotPermissionMode(
        'ask',
        modes('turbo', ['turbo', 'Turbo'], ['review', 'Default permission prompt flow'])
      )
    ).toEqual({ modeId: 'review', policy: 'ask' })
    // Opaque ids and fuzzy copy must not promote a mode to full-access; the
    // bot's explicit full-access bias falls back to the host-managed tier.
    expect(
      pickBotPermissionMode(
        'full-access',
        modes('review', ['review', 'Draft'], ['auto', 'YOLO', 'Auto-approve all tools'])
      )
    ).toEqual({ modeId: HOST_FULL_ACCESS_MODE_ID, policy: 'full-access' })
    expect(pickBotPermissionMode('full-access', modes('build', 'build', 'plan'))).toEqual({
      modeId: HOST_FULL_ACCESS_MODE_ID,
      policy: 'full-access'
    })
  })

  it('falls back to host-managed tiers when the engine advertises no matching mode', () => {
    expect(pickBotPermissionMode('ask', modes('plan', 'plan'))).toEqual({
      modeId: HOST_ASK_MODE_ID,
      policy: 'ask'
    })
    expect(pickBotPermissionMode('accept-edits', modes('plan', 'plan'))).toEqual({
      modeId: HOST_ACCEPT_EDITS_MODE_ID,
      policy: 'accept-edits'
    })
    expect(pickBotPermissionMode('full-access', modes('plan', 'plan'))).toEqual({
      modeId: HOST_FULL_ACCESS_MODE_ID,
      policy: 'full-access'
    })
    expect(pickBotPermissionMode('ask', null)).toEqual({
      modeId: HOST_ASK_MODE_ID,
      policy: 'ask'
    })
    expect(pickBotPermissionMode('accept-edits', null)).toEqual({
      modeId: HOST_ACCEPT_EDITS_MODE_ID,
      policy: 'accept-edits'
    })
    expect(pickBotPermissionMode('full-access', null)).toEqual({
      modeId: HOST_FULL_ACCESS_MODE_ID,
      policy: 'full-access'
    })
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

  it('does not call setMode for same-as-chat and applies host tiers for engines without modes', async () => {
    const setMode = vi.fn(async () => undefined)
    await expect(
      applyBotPermissionMode(setMode, 'sess-1', 'same-as-chat', modes('default', 'default', 'yolo'))
    ).resolves.toBeNull()
    expect(setMode).not.toHaveBeenCalled()
    await expect(applyBotPermissionMode(setMode, 'sess-1', 'ask', undefined)).resolves.toEqual({
      modeId: HOST_ASK_MODE_ID,
      policy: 'ask'
    })
    expect(setMode).toHaveBeenCalledWith('sess-1', HOST_ASK_MODE_ID)
    await expect(applyBotPermissionMode(setMode, 'sess-1', 'full-access', null)).resolves.toEqual({
      modeId: HOST_FULL_ACCESS_MODE_ID,
      policy: 'full-access'
    })
    expect(setMode).toHaveBeenCalledWith('sess-1', HOST_FULL_ACCESS_MODE_ID)
  })
})
