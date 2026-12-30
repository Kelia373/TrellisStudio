import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type APIRequestContext, expect, type Locator, type Page } from 'playwright/test'
import { E2E_BASE_URL, E2E_TOKEN } from './helpers'

/**
 * Shared setup helpers for the four product-trunk E2E specs.
 *
 * Everything here goes through the real troupe-server HTTP routes (providers,
 * routing pools, bots, projects) and the real renderer UI; no browser-side
 * network mocks. Only the external ACP process is faked
 * (`fake-longrun-agent.ts`, spawned by the seeded server).
 */

const AUTH_HEADERS = {
  Authorization: `Bearer ${E2E_TOKEN}`,
  'content-type': 'application/json'
} as const

interface IpcEnvelope<T> {
  success: boolean
  data?: T
  error?: string
  code?: string
}

async function apiCall<T>(
  request: APIRequestContext,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  data?: unknown
): Promise<T> {
  const response = await request.fetch(`${E2E_BASE_URL}${path}`, {
    method,
    headers: AUTH_HEADERS,
    ...(data === undefined ? {} : { data })
  })
  const body = (await response.json()) as IpcEnvelope<T>
  if (!response.ok() || !body.success) {
    throw new Error(
      `${method} ${path} failed: ${response.status()} ${body.code ?? ''} ${body.error ?? ''}`.trim()
    )
  }
  return body.data as T
}

export function uniqueName(prefix: string): string {
  return `${prefix} ${randomUUID().slice(0, 8)}`
}

export interface SeededProvider {
  id: string
  name: string
  models: string[]
  agentId: string
}

/** Register a local API provider account (with models) for pool slot choices. */
export async function seedApiProvider(
  request: APIRequestContext,
  input: { name: string; models: string[]; apiKey?: string | null }
): Promise<SeededProvider> {
  const apiKey = input.apiKey === undefined ? 'sk-e2e-trunk-test-key' : input.apiKey
  const view = await apiCall<{
    id: string
    name: string
    models: string[]
    effectiveAgentId?: string
    agentId?: string
  }>(request, 'POST', '/api-providers', {
    name: input.name,
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9/v1',
    models: input.models,
    defaultModel: input.models[0] ?? null,
    enabled: true,
    agentId: 'opencode',
    ...(apiKey === null ? {} : { apiKey })
  })
  return {
    id: view.id,
    name: view.name,
    models: view.models,
    agentId: view.effectiveAgentId ?? view.agentId ?? 'opencode'
  }
}

export interface PoolSlotInput {
  id?: string
  accountId: string
  agentId: string
  modelId: string
  thinkingLevel?: string | null
  enabled?: boolean
  requireConfirm?: boolean
}

export interface PoolView {
  id: string
  name: string
  entries: Array<{
    id: string
    accountId: string
    agentId: string
    modelId: string
    enabled: boolean
    requireConfirm: boolean
  }>
}

const DEFAULT_RETRY_POLICY = {
  transientRetries: 1,
  backoffMs: 1000,
  cooldownSecs: 60
}

export async function deleteApiProviderApi(request: APIRequestContext, id: string): Promise<void> {
  await apiCall(request, 'POST', '/api-providers/delete', { id }).catch(() => undefined)
}

export async function deletePoolApi(request: APIRequestContext, poolId: string): Promise<void> {
  await apiCall<boolean>(request, 'POST', '/model-pools/delete', { id: poolId }).catch(
    () => undefined
  )
}

export async function createPoolApi(
  request: APIRequestContext,
  input: { name: string; slots: PoolSlotInput[] }
): Promise<PoolView> {
  return apiCall<PoolView>(request, 'POST', '/model-pools', {
    name: input.name,
    entries: input.slots.map((slot) => ({
      id: slot.id ?? `slot_${randomUUID().slice(0, 8)}`,
      accountId: slot.accountId,
      agentId: slot.agentId,
      modelId: slot.modelId,
      thinkingLevel: slot.thinkingLevel ?? null,
      enabled: slot.enabled ?? true,
      requireConfirm: slot.requireConfirm ?? false
    })),
    retryPolicy: DEFAULT_RETRY_POLICY
  })
}

export async function listPoolsApi(request: APIRequestContext): Promise<PoolView[]> {
  return apiCall<PoolView[]>(request, 'GET', '/model-pools')
}

export interface BotView {
  slug: string
  name: string
  folderPath: string
  templateId?: string | null
}

export async function createBotApi(
  request: APIRequestContext,
  input: {
    name: string
    templateId?: string | null
    poolId?: string | null
    agentId?: string
  }
): Promise<BotView> {
  return apiCall<BotView>(request, 'POST', '/bots', {
    name: input.name,
    avatar: null,
    engineBinding: {
      kind: 'acp',
      agentId: input.agentId ?? 'fake-longrun',
      providerId: null,
      model: null,
      poolId: input.poolId ?? 'auto',
      accountId: null
    },
    memoryMode: 'trellis',
    includeUserMd: true,
    mcpMode: 'inherit',
    mcpServerIds: [],
    skillMode: 'inherit',
    skillNames: [],
    permissionBias: 'same-as-chat',
    extraArgs: [],
    templateId: input.templateId ?? null,
    defaultWorkingDir: null,
    enabled: true
  })
}

export async function listBotsApi(request: APIRequestContext): Promise<BotView[]> {
  return apiCall<BotView[]>(request, 'GET', '/bots')
}

export async function deleteBotApi(request: APIRequestContext, slug: string): Promise<void> {
  await apiCall<boolean>(request, 'POST', '/bots/delete', { slug }).catch(() => undefined)
}

export interface ProjectFixture {
  id: string
  name: string
  path: string
}

export async function deleteProjectApi(request: APIRequestContext, id: string): Promise<void> {
  await request
    .delete(`${E2E_BASE_URL}/projects/${id}`, {
      headers: { Authorization: `Bearer ${E2E_TOKEN}` }
    })
    .catch(() => undefined)
}

/** Create a throwaway project folder under the suite workspace; optional files are written first. */
export async function createProjectWithFiles(
  request: APIRequestContext,
  input: { prefix: string; files?: Record<string, string | Uint8Array> }
): Promise<ProjectFixture> {
  const root = process.env.E2E_WORKSPACE_ROOT
  if (!root) throw new Error('E2E_WORKSPACE_ROOT unset — run under tests/e2e global-setup')
  const name = `${input.prefix}-${randomUUID().slice(0, 8)}`
  const path = join(root, name)
  await mkdir(path, { recursive: true })
  for (const [file, content] of Object.entries(input.files ?? {})) {
    const target = join(path, file)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }
  const id = `e2e-proj-${name}`
  await apiCall<unknown>(request, 'POST', '/projects', {
    id,
    name,
    path,
    color: 'blue'
  })
  return { id, name, path }
}

export async function removeProjectFixture(
  request: APIRequestContext,
  fixture: ProjectFixture
): Promise<void> {
  await deleteProjectApi(request, fixture.id)
  await rm(fixture.path, { recursive: true, force: true }).catch(() => undefined)
}

export function toolStrip(page: Page): Locator {
  return page.getByRole('toolbar', { name: 'Tools' })
}

export function toolStripButton(page: Page, name: string): Locator {
  return toolStrip(page).getByRole('button', { name, exact: true })
}

export async function ensureSidebarTab(page: Page, tab: 'bots' | 'projects'): Promise<void> {
  const button = page.getByTestId(`sidebar-tab-${tab}`)
  await expect(button).toBeVisible()
  if ((await button.getAttribute('aria-selected')) !== 'true') {
    await button.click()
  }
  await expect(button).toHaveAttribute('aria-selected', 'true')
}

/** Open global Preferences and land on Settings → 路由池. */
export async function openRoutingPoolSettings(page: Page): Promise<void> {
  await page.getByTestId('rail-footer').getByRole('button', { name: 'Settings' }).click()
  await expect(page.locator('[data-settings-window]')).toBeVisible()
  await page.getByTestId('settings-category-model-pools').click()
  await expect(page.getByTestId('pool-new')).toBeVisible()
}

/**
 * Drag a real Project Explorer file row onto the chat composer with the same
 * in-app `application/json` file payload the renderer's own drag uses.
 */
export async function dragExplorerFileToComposer(
  page: Page,
  fileRow: Locator,
  composer: Locator
): Promise<void> {
  const dataTransfer = await page.evaluateHandle(() => new DataTransfer())
  await fileRow.dispatchEvent('dragstart', { dataTransfer })
  await composer.dispatchEvent('dragenter', { dataTransfer })
  await composer.dispatchEvent('dragover', { dataTransfer })
  await composer.dispatchEvent('drop', { dataTransfer })
  await fileRow.dispatchEvent('dragend', { dataTransfer })
  await dataTransfer.dispose()
}

export function visibleChatComposer(page: Page): Locator {
  return page.locator('[data-chat-composer="true"]').filter({ visible: true }).last()
}

export function visibleChatComposerEditor(page: Page): Locator {
  return page
    .locator('[data-chat-composer="true"] [data-composer-editor="true"]')
    .filter({ visible: true })
    .last()
}

export function visibleModelSelectorTrigger(page: Page): Locator {
  return page
    .locator('[data-testid="agent-model-selector-trigger"]')
    .filter({ visible: true })
    .last()
}

export async function sendPromptInVisibleComposer(page: Page, prompt: string): Promise<void> {
  const editor = visibleChatComposerEditor(page)
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  await expect(async () => {
    await editor.click()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.insertText(prompt)
    await expect(editor).toContainText(prompt, { timeout: 2_500 })
  }).toPass({ timeout: 20_000 })
  await page.keyboard.press('Enter')
}
