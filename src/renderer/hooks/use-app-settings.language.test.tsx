import { PersistenceKeys } from '@shared/types/persistence.types'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { translateText, useT } from '@/lib/i18n'
import { resetDomTranslatorForTest } from '@/lib/i18n/dom-translator'
import { useAppLanguage, useAppSettingsStore } from '@/stores/app-settings-store'
import { DEFAULT_APP_SETTINGS } from '@/types/settings'
import { useAppSettingsLoader, useUpdateAppSetting } from './use-app-settings'
import { useAppliedLanguageSync } from './use-language'

const {
  mockPersistenceRead,
  mockPersistenceWrite,
  mockPersistenceWriteDebounced,
  mockSetTurnTimeout,
  mockSetTurnIdleTimeout,
  mockSetSessionNewTimeout,
  mockSetSessionReopenTimeout,
  mockSetAgentIdleWindow,
  mockSetGroupMaxHops,
  mockGetAgentIdleWindow
} = vi.hoisted(() => ({
  mockPersistenceRead: vi.fn(),
  mockPersistenceWrite: vi.fn(),
  mockPersistenceWriteDebounced: vi.fn(),
  mockSetTurnTimeout: vi.fn(),
  mockSetTurnIdleTimeout: vi.fn(),
  mockSetSessionNewTimeout: vi.fn(),
  mockSetSessionReopenTimeout: vi.fn(),
  mockSetAgentIdleWindow: vi.fn(),
  mockSetGroupMaxHops: vi.fn(),
  mockGetAgentIdleWindow: vi.fn()
}))

// Only the persistence/host I/O boundary is stubbed: the settings store,
// normalizeAppLanguage and syncDocumentLanguage all run for real.
vi.mock('@/lib/api', () => ({
  acpApi: {
    setTurnTimeout: mockSetTurnTimeout,
    setTurnIdleTimeout: mockSetTurnIdleTimeout,
    setSessionNewTimeout: mockSetSessionNewTimeout,
    setSessionReopenTimeout: mockSetSessionReopenTimeout,
    setAgentIdleWindow: mockSetAgentIdleWindow,
    setGroupMaxHops: mockSetGroupMaxHops,
    getAgentIdleWindow: mockGetAgentIdleWindow
  },
  persistenceApi: {
    read: mockPersistenceRead,
    write: mockPersistenceWrite,
    writeDebounced: mockPersistenceWriteDebounced
  }
}))

const originalLanguages = Object.getOwnPropertyDescriptor(navigator, 'languages')
const originalLanguage = Object.getOwnPropertyDescriptor(navigator, 'language')

function setSystemLocales(languages: readonly string[] | undefined, language?: string): void {
  Object.defineProperty(navigator, 'languages', {
    configurable: true,
    get: () => languages
  })
  Object.defineProperty(navigator, 'language', {
    configurable: true,
    get: () => language
  })
}

function restoreNavigator(): void {
  if (originalLanguages) {
    Object.defineProperty(navigator, 'languages', originalLanguages)
  } else {
    delete (navigator as unknown as Record<string, unknown>).languages
  }
  if (originalLanguage) {
    Object.defineProperty(navigator, 'language', originalLanguage)
  } else {
    delete (navigator as unknown as Record<string, unknown>).language
  }
}

function BootHarness(): null {
  useAppSettingsLoader()
  useAppliedLanguageSync()
  return null
}

/** Mirrors how the Preferences page reads the active language and its label. */
function LanguagePreferenceProbe(): ReactElement {
  const language = useAppLanguage()
  const t = useT()
  return (
    <div>
      <span data-testid="app-language-value">{language}</span>
      <span data-testid="settings-language-label">{t('Language')}</span>
    </div>
  )
}

function renderApp(): ReturnType<typeof render> {
  return render(
    <>
      <BootHarness />
      <LanguagePreferenceProbe />
    </>
  )
}

function expectActiveLanguage(language: 'en' | 'zh-CN'): void {
  expect(document.documentElement.lang).toBe(language)
  expect(document.documentElement.dataset.language).toBe(language)
  expect(useAppSettingsStore.getState().settings.language).toBe(language)
  expect(screen.getByTestId('app-language-value')).toHaveTextContent(language)
  expect(screen.getByTestId('settings-language-label')).toHaveTextContent(
    translateText('Language', language)
  )
}

describe('first-launch system language selection', () => {
  let storedRecord: unknown

  beforeEach(() => {
    vi.clearAllMocks()
    storedRecord = undefined
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS },
      isLoaded: false,
      hostRead: 'pending'
    })
    document.documentElement.lang = ''
    document.documentElement.dataset.language = ''
    document.title = ''

    mockPersistenceRead.mockImplementation(async () =>
      storedRecord === undefined
        ? { success: false, code: 'KEY_NOT_FOUND', error: 'Key not found' }
        : { success: true, data: structuredClone(storedRecord) }
    )
    mockPersistenceWrite.mockResolvedValue({ success: true, data: undefined })
    mockPersistenceWriteDebounced.mockImplementation(async (_key: string, data: unknown) => {
      storedRecord = structuredClone(data)
      return { success: true, data: undefined }
    })
    mockSetTurnTimeout.mockResolvedValue(undefined)
    mockSetTurnIdleTimeout.mockResolvedValue(undefined)
    mockSetSessionNewTimeout.mockResolvedValue(undefined)
    mockSetSessionReopenTimeout.mockResolvedValue(undefined)
    mockSetAgentIdleWindow.mockResolvedValue(undefined)
    mockSetGroupMaxHops.mockResolvedValue(undefined)
    mockGetAgentIdleWindow.mockResolvedValue({ secs: 1800, source: 'default' })
  })

  afterEach(() => {
    cleanup()
    resetDomTranslatorForTest()
    restoreNavigator()
  })

  it.each([
    ['zh-CN', ['zh-CN', 'en-US'], 'zh-CN'],
    ['zh-Hans', ['zh-Hans', 'en-US'], 'zh-CN'],
    ['zh-TW', ['zh-TW'], 'zh-CN']
  ])('starts in Chinese on a Chinese (%s) system', async (_name, languages, expected) => {
    setSystemLocales(languages, 'en-US')

    renderApp()

    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
    expectActiveLanguage(expected)
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalled()
  })

  it.each([
    ['en-US', ['en-US'], 'en'],
    ['ja-JP', ['ja-JP'], 'en'],
    ['missing', undefined, 'en']
  ])('starts in English on an English/other (%s) system', async (_name, languages, expected) => {
    setSystemLocales(languages, undefined)

    renderApp()

    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
    expectActiveLanguage(expected)
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalled()
  })

  it('reads navigator.languages[0] first and falls back to navigator.language', async () => {
    setSystemLocales(['en-US', 'zh-CN'], 'zh-CN')
    const first = renderApp()
    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
    expectActiveLanguage('en')
    first.unmount()

    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS },
      isLoaded: false,
      hostRead: 'pending'
    })
    setSystemLocales([], 'zh-CN')
    renderApp()
    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
    expectActiveLanguage('zh-CN')
  })

  it('keeps a manually chosen English on a Chinese system after reload', async () => {
    setSystemLocales(['zh-CN', 'en-US'], 'zh-CN')
    const first = renderApp()
    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
    expectActiveLanguage('zh-CN')

    const updater = render(<UpdateLanguageProbe />)
    act(() => {
      screen.getByRole('button', { name: 'set-en' }).click()
    })
    await waitFor(() => expect(storedRecord).toBeDefined())
    expect(storedRecord).toEqual(expect.objectContaining({ language: 'en' }))
    expectActiveLanguage('en')
    updater.unmount()

    first.unmount()
    cleanup()
    resetDomTranslatorForTest()
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS },
      isLoaded: false,
      hostRead: 'pending'
    })

    // Reloading on the same Chinese system must honor the persisted choice.
    renderApp()
    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('found'))
    expectActiveLanguage('en')
  })

  it('keeps a manually chosen Chinese on an English system after reload', async () => {
    setSystemLocales(['en-US'], 'en-US')
    const first = renderApp()
    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('missing'))
    expectActiveLanguage('en')

    const updater = render(<UpdateLanguageProbe />)
    act(() => {
      screen.getByRole('button', { name: 'set-zh' }).click()
    })
    await waitFor(() => expect(storedRecord).toBeDefined())
    expect(storedRecord).toEqual(expect.objectContaining({ language: 'zh-CN' }))
    expectActiveLanguage('zh-CN')
    updater.unmount()

    first.unmount()
    cleanup()
    resetDomTranslatorForTest()
    useAppSettingsStore.setState({
      settings: { ...DEFAULT_APP_SETTINGS },
      isLoaded: false,
      hostRead: 'pending'
    })

    renderApp()
    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('found'))
    expectActiveLanguage('zh-CN')
  })

  it('fills a missing language field from the system locale without losing other settings', async () => {
    const { language: _missing, ...legacyRecord } = DEFAULT_APP_SETTINGS
    storedRecord = {
      ...legacyRecord,
      terminalFontSize: 17,
      appearanceMode: 'light',
      linkOpenMode: 'troupe'
    }
    setSystemLocales(['zh-CN'], 'zh-CN')

    renderApp()

    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('found'))
    expectActiveLanguage('zh-CN')
    const settings = useAppSettingsStore.getState().settings
    expect(settings.terminalFontSize).toBe(17)
    expect(settings.appearanceMode).toBe('light')
    expect(settings.linkOpenMode).toBe('troupe')
    expect(mockPersistenceWriteDebounced).toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.objectContaining({
        language: 'zh-CN',
        terminalFontSize: 17,
        appearanceMode: 'light',
        linkOpenMode: 'troupe'
      })
    )
  })

  it('does not write over settings when the read fails for a non-KEY_NOT_FOUND reason', async () => {
    setSystemLocales(['zh-CN'], 'zh-CN')
    mockPersistenceRead.mockResolvedValueOnce({
      success: false,
      code: 'WS_ERROR',
      error: 'store unavailable'
    })

    renderApp()

    await waitFor(() => expect(useAppSettingsStore.getState().hostRead).toBe('failed'))
    expect(useAppSettingsStore.getState().isLoaded).toBe(true)
    expect(useAppSettingsStore.getState().settings).toEqual(DEFAULT_APP_SETTINGS)
    expect(document.documentElement.lang).toBe('en')
    expect(mockPersistenceWrite).not.toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.anything()
    )
    expect(mockPersistenceWriteDebounced).not.toHaveBeenCalledWith(
      PersistenceKeys.appSettings,
      expect.anything()
    )
  })
})

function UpdateLanguageProbe(): ReactElement {
  const update = useUpdateAppSetting()
  return (
    <div>
      <button type="button" onClick={() => void update('language', 'en')}>
        set-en
      </button>
      <button type="button" onClick={() => void update('language', 'zh-CN')}>
        set-zh
      </button>
    </div>
  )
}
