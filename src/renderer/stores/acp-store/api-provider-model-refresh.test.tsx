import { PersistenceKeys } from '@shared/types/persistence.types'
import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sharedFake } from '@/lib/__tests__/shared-watch-fake'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@/lib/tauri-runtime', () => ({
  isTauriContext: vi.fn(() => true),
  cleanupTauriListener: vi.fn()
}))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/lib/api', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/api')>()),
  persistenceApi: (await import('@/lib/__tests__/shared-watch-fake')).sharedFake.api
}))

import {
  resetPersistedCatalogsForTests,
  useOtherAgentCatalog
} from '@/components/chat/agent-model-selector/use-model-catalog'
import { resetApiProviderEventsForTests, useApiProviderEvents } from '@/lib/api-provider-events'
import { refreshModelCatalogsForApiProviders } from '@/lib/api-provider-model-sync'
import { useAcpStore } from '@/stores/acp-store'
import { FRESH } from '@/stores/acp-store/testkit'

const CONFIG_ID = 'opencode'
const CWD = '/work'

const storedConfig = {
  id: CONFIG_ID,
  configId: CONFIG_ID,
  name: 'OpenCode',
  command: 'opencode',
  args: ['acp'],
  env: {},
  allowTerminal: false,
  templateId: 'opencode'
}

function modelOption(models: string[]) {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: models[0] ?? '',
    options: models.map((model) => ({ value: model, name: model }))
  }
}

function cacheWith(models: string[]) {
  return {
    models: null,
    configOptions: models.length > 0 ? [modelOption(models)] : [],
    modes: null,
    updatedAt: Date.now()
  }
}

async function flushAutoLoad(): Promise<void> {
  await waitFor(
    () => {
      expect(useAcpStore.getState().prepareChat).toHaveBeenCalled()
    },
    { timeout: 3000, interval: 20 }
  )
}

describe('API provider model discovery refreshes selectors without restart', () => {
  beforeEach(() => {
    sharedFake.reset(true)
    resetPersistedCatalogsForTests()
    resetApiProviderEventsForTests()
    useAcpStore.setState({
      ...FRESH,
      agentConfigs: [storedConfig as never],
      agentOptionsCache: {
        [CONFIG_ID]: cacheWith([]) as never
      }
    })
  })

  it('invalidates stale catalogs and shows 11 newly discovered models in the picker', async () => {
    const prepare = vi
      .fn()
      .mockImplementationOnce(async () => {
        // Initial cold process: the provider had no models yet.
        useAcpStore.setState((s) => ({
          agentOptionsCache: { ...s.agentOptionsCache, [CONFIG_ID]: cacheWith([]) as never }
        }))
        return {}
      })
      .mockImplementation(async () => {
        // Fresh process after the probe persisted the 11 models.
        useAcpStore.setState((s) => ({
          agentOptionsCache: {
            ...s.agentOptionsCache,
            [CONFIG_ID]: cacheWith(
              Array.from({ length: 11 }, (_, index) => `minimax-model-${index + 1}`)
            ) as never
          }
        }))
        return {}
      })
    useAcpStore.setState({ prepareChat: prepare as never })

    const { result } = renderHook(() =>
      useOtherAgentCatalog({ cwd: CWD, projectId: '' }, CONFIG_ID, true)
    )
    await flushAutoLoad()
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(result.current.catalog?.options ?? []).toHaveLength(0)

    // API account probe returned 11 models and the host saved them: broadcast
    // the change; the selector must refresh in place.
    await refreshModelCatalogsForApiProviders([{ enabled: true }])
    expect(useApiProviderEvents.getState().revision).toBe(1)
    expect(useAcpStore.getState().agentOptionsCache[CONFIG_ID]).toBeUndefined()
    expect(sharedFake.api.delete).toHaveBeenCalledWith(PersistenceKeys.agentModelCatalog(CONFIG_ID))
    expect(prepare).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2), {
      timeout: 3000,
      interval: 20
    })
    await waitFor(() => expect(result.current.catalog?.options).toHaveLength(11), {
      timeout: 3000,
      interval: 20
    })
    expect(result.current.catalog?.options.map((option) => option.value)).toEqual(
      Array.from({ length: 11 }, (_, index) => `minimax-model-${index + 1}`)
    )
  })
})
