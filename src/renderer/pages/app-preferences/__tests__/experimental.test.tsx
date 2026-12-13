import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { tauriRef } = vi.hoisted(() => ({ tauriRef: { current: false } }))

vi.mock('@/lib/tauri-runtime', () => ({ isTauriContext: () => tauriRef.current }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/api-providers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api-providers')>('@/lib/api-providers')
  return { ...actual, listApiProviders: vi.fn(async () => ({ ok: true, data: [] })) }
})
vi.mock('@/lib/bots-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bots-api')>('@/lib/bots-api')
  return { ...actual, listBots: vi.fn(async () => ({ ok: true, data: [] })) }
})

import { useAppSettingsStore } from '@/stores/app-settings-store'
import { ExperimentalSection, TRY_RUNE_URL } from '../experimental-section'

const originalFetch = globalThis.fetch

function mockHealth(body: unknown, ok = true): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() =>
    Promise.resolve({ ok, json: () => Promise.resolve(body) } as unknown as Response)
  )
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function renderSection(navigate = vi.fn()) {
  render(<ExperimentalSection navigate={navigate} />)
  return navigate
}

describe('ExperimentalSection', () => {
  beforeEach(() => {
    tauriRef.current = false
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('shows "Try the Rune client" when the server reports runeClient', async () => {
    const fetchMock = mockHealth({ status: 'ok', runeClient: true })
    renderSection()
    expect(await screen.findByText('Try the Rune client')).toBeTruthy()
    expect(String(fetchMock.mock.calls[0]?.[0])).toEndWith('/health')
  })

  it('navigates this device to /?ui=rune when pressed', async () => {
    mockHealth({ status: 'ok', runeClient: true })
    const navigate = renderSection()
    const link = await screen.findByRole('link', { name: 'Try the Rune client' })
    expect(link.getAttribute('href')).toBe('/?ui=rune')
    fireEvent.click(link)
    expect(navigate).toHaveBeenCalledWith(TRY_RUNE_URL)
    expect(TRY_RUNE_URL).toBe('/?ui=rune')
  })

  it('hides the row when the server has no Rune bundle', async () => {
    const fetchMock = mockHealth({ status: 'ok', runeClient: false })
    renderSection()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    // The feature flags are always offered; only the client row is absent.
    expect(await screen.findByText('Features')).toBeTruthy()
    expect(screen.queryByText('Try the Rune client')).toBeNull()
  })

  it('leaves a modified click to the browser', async () => {
    mockHealth({ status: 'ok', runeClient: true })
    const navigate = renderSection()
    fireEvent.click(await screen.findByRole('link', { name: 'Try the Rune client' }), {
      ctrlKey: true
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('hides the row when /health fails', async () => {
    const fetchMock = mockHealth(null, false)
    renderSection()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(screen.queryByText('Try the Rune client')).toBeNull()
  })

  it('hides the row on desktop without probing the server', () => {
    tauriRef.current = true
    const fetchMock = mockHealth({ status: 'ok', runeClient: true })
    renderSection()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByText('Try the Rune client')).toBeNull()
  })

  it('turns the model API experiment on through the settings store', async () => {
    mockHealth({ status: 'ok', runeClient: false })
    renderSection()
    const toggle = await waitFor(() => {
      const element = document.getElementById('experimental-api-via-opencode')
      expect(element).not.toBeNull()
      return element as HTMLElement
    })
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(useAppSettingsStore.getState().settings.experimentalApiViaOpenCode).toBe(true)
    )
    // On, the panel appears below the switches.
    expect(await screen.findByText('No API providers')).toBeTruthy()
    useAppSettingsStore.getState().updateSetting('experimentalApiViaOpenCode', false)
  })

  it('shows no provider panel while the experiment is off', async () => {
    mockHealth({ status: 'ok', runeClient: false })
    renderSection()
    expect(await screen.findByText('Features')).toBeTruthy()
    expect(screen.queryByText('No API providers')).toBeNull()
    expect(screen.queryByText(/providers?$/)).toBeNull()
  })

  it('shows the bot panel only when the bot experiment is on', async () => {
    mockHealth({ status: 'ok', runeClient: false })
    renderSection()
    expect(await screen.findByText('Features')).toBeTruthy()
    expect(screen.queryByText('No bots yet')).toBeNull()

    useAppSettingsStore.getState().updateSetting('experimentalBot', true)
    expect(await screen.findByText('No bots yet')).toBeTruthy()
    useAppSettingsStore.getState().updateSetting('experimentalBot', false)
  })
})
