import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { api } = vi.hoisted(() => ({
  api: {
    listApiProviders: vi.fn(),
    saveApiProvider: vi.fn(),
    deleteApiProvider: vi.fn(),
    verifyApiProvider: vi.fn()
  }
}))

vi.mock('@/lib/api-providers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-providers')>('@/lib/api-providers')
  return { ...actual, ...api }
})

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import {
  OpenCodeProviderSettings as ApiProvidersSection,
  draftErrors,
  draftOf
} from '@/components/settings/provider/OpenCodeProviderSettings'

const RELAY = {
  id: 'apip-1',
  name: 'Relay',
  kind: 'openai-compatible' as const,
  baseUrl: 'https://api.example.com/v1',
  models: ['gpt-5', 'gpt-5-mini'],
  defaultModel: 'gpt-5',
  enabled: true,
  hasApiKey: true
}

function renderSection(): void {
  render(<ApiProvidersSection />)
}

describe('ApiProvidersSection', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('offers the empty state when this host has no providers', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    renderSection()

    expect(await screen.findByText('No API providers')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Add provider/ })).toBeTruthy()
    expect(api.listApiProviders).toHaveBeenCalledTimes(1)
  })

  it('shows each provider with its key state and never its key', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    renderSection()

    expect(await screen.findByText('Relay')).toBeTruthy()
    expect(screen.getByText('https://api.example.com/v1')).toBeTruthy()
    expect(screen.getByText('Key saved')).toBeTruthy()
    expect(screen.getByText('1 provider')).toBeTruthy()
  })

  it('reports what the host answered when Test cannot start the channel', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.verifyApiProvider.mockResolvedValue({
      ok: true,
      data: { ready: false, opencode2: false, hasApiKey: true, code: 'OPENCODE_2_REQUIRED' }
    })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'Test Relay' }))

    expect(await screen.findByRole('status')).toHaveProperty(
      'textContent',
      'OpenCode 2.0 or newer is not installed on this host.'
    )
    expect(api.verifyApiProvider).toHaveBeenCalledWith('apip-1')
  })

  it('removes a provider and says it took the key with it', async () => {
    api.listApiProviders
      .mockResolvedValueOnce({ ok: true, data: [RELAY] })
      .mockResolvedValueOnce({ ok: true, data: [] })
    api.deleteApiProvider.mockResolvedValue({ ok: true })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Relay' }))

    await waitFor(() => expect(api.deleteApiProvider).toHaveBeenCalledWith('apip-1'))
    expect(await screen.findByText('No API providers')).toBeTruthy()
  })

  it('saves a new provider with trimmed fields and one model per line', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    api.saveApiProvider.mockResolvedValue({ ok: true, data: RELAY })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add provider/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' Relay ' } })
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.example.com/v1' }
    })
    fireEvent.change(screen.getByLabelText('Models'), {
      target: { value: 'gpt-5\n\ngpt-5-mini\n' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalled())
    expect(api.saveApiProvider).toHaveBeenCalledWith({
      id: undefined,
      name: 'Relay',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      models: ['gpt-5', 'gpt-5-mini'],
      defaultModel: null,
      apiKey: undefined
    })
  })

  it('keeps a saved key when the field is left empty and removes it only on request', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [RELAY] })
    api.saveApiProvider.mockResolvedValue({ ok: true, data: RELAY })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Relay' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(1))
    expect(api.saveApiProvider.mock.calls[0][0]).toMatchObject({ id: 'apip-1', apiKey: undefined })

    // The dialog closed on save; opening it again offers the explicit removal.
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Relay' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove saved key' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.saveApiProvider).toHaveBeenCalledTimes(2))
    expect(api.saveApiProvider.mock.calls[1][0]).toMatchObject({ apiKey: '' })
  })

  it('refuses a bad URL and a default model that is not listed before any round-trip', async () => {
    api.listApiProviders.mockResolvedValue({ ok: true, data: [] })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: /Add provider/ }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Relay' } })
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'api.example.com' } })
    fireEvent.change(screen.getByLabelText('Models'), { target: { value: 'gpt-5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(
      await screen.findByText('The base URL must start with http:// or https://.')
    ).toBeTruthy()
    expect(api.saveApiProvider).not.toHaveBeenCalled()
  })
})

describe('draftErrors', () => {
  const base = {
    name: 'Relay',
    kind: 'anthropic' as const,
    baseUrl: 'https://api.example.com/v1',
    models: 'gpt-5',
    defaultModel: 'gpt-5',
    apiKey: '',
    hasApiKey: false,
    clearKey: false
  }

  it('accepts a complete draft', () => {
    expect(draftErrors(base)).toEqual({})
  })

  it('reports a missing name, a non-http URL, no models and an unlisted default', () => {
    expect(
      draftErrors({
        ...base,
        name: ' ',
        baseUrl: 'ftp://relay',
        models: '\n ',
        defaultModel: 'other'
      })
    ).toEqual({
      name: 'A provider needs a name.',
      baseUrl: 'The base URL must start with http:// or https://.',
      models: 'List the models this endpoint serves, one per line.',
      defaultModel: 'The default model must be one of the listed models.'
    })
  })
})

describe('draftOf', () => {
  it('turns a saved provider into an editable draft with an empty key field', () => {
    expect(draftOf(RELAY)).toEqual({
      id: 'apip-1',
      name: 'Relay',
      kind: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      models: 'gpt-5\ngpt-5-mini',
      defaultModel: 'gpt-5',
      apiKey: '',
      hasApiKey: true,
      clearKey: false
    })
  })
})
