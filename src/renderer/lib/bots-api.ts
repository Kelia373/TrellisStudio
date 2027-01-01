/**
 * Bots — the assets a persona runs on, from the renderer's side.
 *
 * A bot is a directory on the host: `SOUL.md` (the only file that says how it
 * works), `MEMORY.md` (one dated fact per line), `memory/<topic>.md` and
 * `skills/`. The host owns `bot.json`, the manifest that assembles them. This
 * facade never sees the host's paths: it addresses a bot by slug and one file
 * by a name the host accepts (`SOUL.md`, `MEMORY.md`, `memory/<topic>.md`,
 * `USER.md`).
 *
 * The route (`/bots`) is the capability of record; the desktop `invoke` path
 * calls the same Rust service. Failures are normalized to
 * `{ ok: false, message }`, and a message never carries file contents.
 */

import { invoke } from '@tauri-apps/api/core'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { webServerBots } from '@/lib/web-server-api'

/** Where the bot's model channel runs. */
export type EngineKind = 'acp' | 'opencode-api'

/** Transport a bot-private MCP server speaks. Omitted, it follows command/url. */
export type PrivateMcpTransport = 'stdio' | 'http' | 'sse'

/** One entry in a bot's own `.trellis/bot-tools.json`. */
export interface PrivateMcpServer {
  name: string
  command?: string
  args?: string[]
  url?: string
  transport?: PrivateMcpTransport
  env?: Record<string, string>
  headers?: Record<string, string>
}

/** The on-disk `.trellis/bot-tools.json` body the host reads and saves. */
export interface PrivateMcpConfig {
  servers: PrivateMcpServer[]
}

/** One native external-platform connector's live host state. */
export type ConnectorId = 'github' | 'google' | 'composio' | 'slack' | 'linear'
export type ConnectorState = 'connected' | 'not_installed' | 'not_connected' | 'coming_soon'

export interface ConnectorStatus {
  id: ConnectorId
  name: string
  description: string
  state: ConnectorState
  connected: boolean
  available: boolean
  account?: string | null
  host?: string | null
  detail?: string | null
  loginCommand?: string | null
  guidance?: string | null
}

/** One bot's persisted binding for a connector. */
export interface BotConnectorBinding {
  enabled: boolean
  repos?: string[]
  account?: string | null
}

/** A bot's Composio binding: enabled + whitelisted connected app slugs. */
export interface BotComposioBinding {
  enabled: boolean
  apps: string[]
}

/** `.trellis/connectors.json` for a bot: connectors are separate from MCP. */
export interface BotConnectorsConfig {
  github: BotConnectorBinding
  google: BotConnectorBinding
  composio: BotComposioBinding
}

/** One connected account under the host's Composio project. */
export interface ComposioConnectedAccount {
  id: string
  appSlug: string
  status: string
  accountLabel?: string | null
  active: boolean
}

/** Composio key custody state plus the connected accounts (never the key). */
export interface ComposioStatus {
  configured: boolean
  accounts: ComposioConnectedAccount[]
}

/** Browser OAuth link returned by Composio for one app. */
export interface ComposioOAuthLink {
  appSlug: string
  redirectUrl: string
  authConfigId?: string | null
  connectedAccountId?: string | null
  expiresAt?: string | null
}

export function emptyBotConnectorsConfig(): BotConnectorsConfig {
  return {
    github: { enabled: false, repos: [] },
    google: { enabled: false, account: null },
    composio: { enabled: false, apps: [] }
  }
}

export function normalizeBotConnectorsConfig(
  raw: Partial<BotConnectorsConfig> | null | undefined
): BotConnectorsConfig {
  const seenApps = new Set<string>()
  const apps: string[] = []
  if (Array.isArray(raw?.composio?.apps)) {
    for (const value of raw.composio.apps) {
      if (typeof value !== 'string') continue
      const slug = value.trim().toLowerCase()
      if (!slug || seenApps.has(slug)) continue
      seenApps.add(slug)
      apps.push(slug)
    }
  }
  return {
    github: {
      enabled: Boolean(raw?.github?.enabled),
      repos: Array.isArray(raw?.github?.repos)
        ? raw.github.repos.filter(
            (repo): repo is string => typeof repo === 'string' && repo.trim() !== ''
          )
        : []
    },
    google: {
      enabled: Boolean(raw?.google?.enabled),
      account:
        typeof raw?.google?.account === 'string' && raw.google.account.trim()
          ? raw.google.account.trim()
          : null
    },
    composio: {
      enabled: Boolean(raw?.composio?.enabled),
      apps
    }
  }
}

export interface EngineBinding {
  kind: EngineKind
  agentId?: string | null
  providerId?: string | null
  model?: string | null
  /** Reasoning effort (`thought_level` config value, e.g. `high`) a chat starts on. */
  thoughtLevel?: string | null
  /**
   * Routing pool id (`auto` or a custom pool id). Absent on older bot.json
   * manifests, which are interpreted as the built-in `auto` pool while keeping
   * `agentId`/`providerId`/`model`/`thoughtLevel` as the new-session defaults.
   */
  poolId?: string | null
  /** Optional default account key for the auto pool. */
  accountId?: string | null
}

export type MemoryMode = 'trellis' | 'native' | 'off'
export type McpMode = 'inherit' | 'isolated'
export type SkillMode = 'inherit' | 'isolated'
export type PermissionBias = 'same-as-chat' | 'ask' | 'accept-edits' | 'full-access'

/** Map legacy bot.json permission values to the current permission tiers. */
export function normalizePermissionBias(raw: unknown): PermissionBias {
  if (raw === 'ask' || raw === 'read-only') return 'ask'
  if (raw === 'accept-edits') return 'accept-edits'
  if (raw === 'full-access') return 'full-access'
  // same-as-chat plus legacy workspace-write/auto-worktree and unknown values.
  return 'same-as-chat'
}

export interface BotMeta {
  slug: string
  name: string
  avatar?: string | null
  engineBinding: EngineBinding
  memoryMode: MemoryMode
  includeUserMd: boolean
  mcpMode: McpMode
  mcpServerIds: string[]
  skillMode: SkillMode
  skillNames: string[]
  permissionBias: PermissionBias
  /** Whether the bot is offered in the Rail. Defaults to on. */
  enabled: boolean
  /** Flags the bot engine starts with; one entry is one argument. */
  extraArgs: string[]
  /** Built-in template this bot was created from, when any. */
  templateId?: string | null
  /**
   * The Bot's default project folder (single persisted source for both the
   * configured default project and the launcher's default placement): a
   * registered project's root path, or null for no default. New chats fall back
   * from it to the Bot's last used project and then to the Bot's own folder.
   */
  defaultWorkingDir?: string | null
}

/** A bot with the state of its files, as the list shows it. */
export interface BotView extends BotMeta {
  soulBytes: number
  /** The bot own folder on this host. */
  folderPath: string
  memoryLines: number
  skills: string[]
  /** How many private MCP servers live in the bot's `.trellis/bot-tools.json`. */
  privateMcpCount?: number
}

/** A save sends the manifest; `slug` absent creates a bot from the name. */
export type SaveBotInput = Omit<BotMeta, 'slug'> & { slug?: string }

export interface BotFile {
  target: string
  content: string
  exists: boolean
  bytes: number
  /** SHA-256 fingerprint of the bytes on disk (`absent` when missing). */
  revision?: string
}

export interface SkillRef {
  directory: string
  name: string
  description: string
}

export interface PreviewSource {
  path: string
  bytes: number
  included: boolean
}

export interface InjectionPreview {
  instructions: string
  skills: SkillRef[]
  sources: PreviewSource[]
  bytes: number
}

/** One `memory/<topic>.md` file. */
export interface BotMemoryTopic {
  name: string
  bytes: number
}

/** One structured dated fact parsed from `MEMORY.md`. */
export interface BotMemoryEntry {
  id: string
  lineIndex: number
  date: string
  time?: string | null
  content: string
  rawLine: string
}

/** One persisted `MEMORY.md` change-log record. */
export interface BotMemoryChangelogEntry {
  id: string
  op: 'add' | 'forget' | 'edit'
  content: string
  previousContent?: string | null
  actor: 'bot' | 'owner'
  createdAt: number
  date: string
}

/** One `skills/<name>/SKILL.md`, as a bot's page lists it. */
export interface BotSkillEntry {
  name: string
  description: string
  bytes: number
}

/** A skill's file, for an editor. */
export interface BotSkillFile {
  name: string
  content: string
}

export interface BotOutcome<T> {
  ok: boolean
  data?: T
  /** A value-free reason, for a toast. */
  message?: string
  /** Stable host error code when known (e.g. `BOT_FILE_CONFLICT`). */
  code?: string
}

/** Alias used by the structured-memory facade contract. */
export type BotApiOutcome<T> = BotOutcome<T>

/** Stable code for an optimistic-lock conflict on a bot file save. */
export const BOT_FILE_CONFLICT_CODE = 'BOT_FILE_CONFLICT'

function outcomeFailure(result: { error?: string; code?: string }): BotOutcome<never> {
  return { ok: false, message: result.error || result.code, code: result.code }
}

/** The files a client may address. `USER.md` is the shared profile. */
export const BOT_FILE_TARGETS = {
  soul: 'SOUL.md',
  memory: 'MEMORY.md',
  user: 'USER.md'
} as const

export const MEMORY_MODE_LABEL: Record<MemoryMode, string> = {
  trellis: 'Trellis memory',
  native: 'The engine’s own memory',
  off: 'No memory'
}

export const PERMISSION_BIAS_LABEL: Record<PermissionBias, string> = {
  'same-as-chat': 'Same as chat',
  ask: 'Ask for approval',
  'accept-edits': 'Accept edits',
  'full-access': 'Full access'
}

/** The full manifest save input for an existing bot, with optional overrides. */
export function saveInputFromBot(
  bot: BotView,
  overrides: Partial<SaveBotInput> = {}
): SaveBotInput {
  return {
    slug: bot.slug,
    name: bot.name,
    avatar: bot.avatar ?? null,
    engineBinding: bot.engineBinding,
    memoryMode: bot.memoryMode,
    includeUserMd: bot.includeUserMd,
    mcpMode: bot.mcpMode,
    mcpServerIds: bot.mcpServerIds,
    skillMode: bot.skillMode,
    skillNames: bot.skillNames,
    permissionBias: normalizePermissionBias(bot.permissionBias),
    enabled: bot.enabled,
    extraArgs: bot.extraArgs,
    templateId: bot.templateId ?? null,
    defaultWorkingDir: bot.defaultWorkingDir ?? null,
    ...overrides
  }
}

async function run<T>(source: string, work: () => Promise<BotOutcome<T>>): Promise<BotOutcome<T>> {
  try {
    return await work()
  } catch (error) {
    const message = String(error)
    const prefixed = message.match(/^([A-Z][A-Z0-9_]*):\s*(.*)$/)
    void logFrontendError({
      level: 'error',
      source: `bots.${source}`,
      message: `Bot request failed (${message})`
    })
    return prefixed
      ? { ok: false, message: prefixed[2], code: prefixed[1] }
      : { ok: false, message }
  }
}

/** Every bot, with its file state. */
export function listBots(): Promise<BotOutcome<BotView[]>> {
  return run('list', async () => {
    if (isTauriContext()) {
      const bots = await invoke<BotView[]>('bots_list')
      return { ok: true, data: bots }
    }
    const result = await webServerBots.list()
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Create a bot (no slug) or update one's manifest. */
export function saveBot(input: SaveBotInput): Promise<BotOutcome<BotView>> {
  return run('save', async () => {
    if (isTauriContext()) {
      const saved = await invoke<BotView>('bots_save', { request: input })
      return { ok: true, data: saved }
    }
    const result = await webServerBots.save(input)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as BotView }
  })
}

/** Remove a bot and its directory. */
export function deleteBot(slug: string): Promise<BotOutcome<boolean>> {
  return run('delete', async () => {
    if (isTauriContext()) {
      const removed = await invoke<boolean>('bots_delete', { request: { slug } })
      return { ok: true, data: removed }
    }
    const result = await webServerBots.remove(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? false }
  })
}

/**
 * Restart a bot's main chat at the host: demote its persisted home chat now
 * (one host transaction). Returns the demoted session ids.
 */
export function clearBotHome(slug: string, txnId?: string): Promise<BotOutcome<string[]>> {
  return run('clear-home', async () => {
    if (isTauriContext()) {
      const changed = await invoke<string[]>('bots_clear_home', {
        request: { slug, ...(txnId ? { txnId } : {}) }
      })
      return { ok: true, data: changed }
    }
    const result = await webServerBots.clearHome(slug, txnId)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Copy a bot's authored files into a new one. */
export function duplicateBot(slug: string, name: string): Promise<BotOutcome<BotView>> {
  return run('duplicate', async () => {
    if (isTauriContext()) {
      const copy = await invoke<BotView>('bots_duplicate', { request: { slug, name } })
      return { ok: true, data: copy }
    }
    const result = await webServerBots.duplicate(slug, name)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as BotView }
  })
}

/** Read one file; `slug` is ignored for `USER.md`. */
export function readBotFile(slug: string, target: string): Promise<BotOutcome<BotFile>> {
  return run('read', async () => {
    if (isTauriContext()) {
      const file = await invoke<BotFile>('bots_file_read', { request: { slug, target } })
      return { ok: true, data: file }
    }
    const result = await webServerBots.readFile(slug, target)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as BotFile }
  })
}

/** Write one file; `slug` is ignored for `USER.md`. */
export function writeBotFile(
  slug: string,
  target: string,
  content: string,
  expectedRevision?: string
): Promise<BotOutcome<BotFile>> {
  return run('write', async () => {
    if (isTauriContext()) {
      const file = await invoke<BotFile>('bots_file_write', {
        request: {
          slug,
          target,
          content,
          ...(expectedRevision !== undefined ? { expectedRevision } : {})
        }
      })
      return { ok: true, data: file }
    }
    const result = await webServerBots.writeFile(slug, target, content, expectedRevision)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as BotFile }
  })
}

/**
 * Read the bot's own private MCP servers from `.trellis/bot-tools.json`.
 * A missing file reads as `{ servers: [] }`.
 */
export function readBotPrivateMcp(slug: string): Promise<BotOutcome<PrivateMcpConfig>> {
  return run('private-mcp-read', async () => {
    if (isTauriContext()) {
      const config = await invoke<PrivateMcpConfig>('bots_private_mcp_read', {
        request: { slug }
      })
      return { ok: true, data: { servers: config?.servers ?? [] } }
    }
    const result = await webServerBots.readPrivateMcp(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: { servers: result.data?.servers ?? [] } }
  })
}

/** Save the bot's private MCP servers to `.trellis/bot-tools.json` only. */
export function saveBotPrivateMcp(
  slug: string,
  servers: PrivateMcpServer[]
): Promise<BotOutcome<PrivateMcpConfig>> {
  return run('private-mcp-save', async () => {
    if (isTauriContext()) {
      const config = await invoke<PrivateMcpConfig>('bots_private_mcp_save', {
        request: { slug, servers }
      })
      return { ok: true, data: { servers: config?.servers ?? [] } }
    }
    const result = await webServerBots.savePrivateMcp(slug, servers)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: { servers: result.data?.servers ?? [] } }
  })
}

/** Probe the host's real connector statuses (GitHub, Google/Gmail, …). */
export function listConnectorStatuses(refresh = false): Promise<BotOutcome<ConnectorStatus[]>> {
  return run('connectors-status', async () => {
    if (isTauriContext()) {
      const statuses = await invoke<ConnectorStatus[]>('bots_connectors_status', {
        request: { refresh }
      })
      return { ok: true, data: statuses }
    }
    const result = await webServerBots.connectorsStatus(refresh)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Read a bot's own connector bindings from `.trellis/connectors.json`. */
export function readBotConnectors(slug: string): Promise<BotOutcome<BotConnectorsConfig>> {
  return run('connectors-read', async () => {
    if (isTauriContext()) {
      const config = await invoke<BotConnectorsConfig>('bots_connectors_read', {
        request: { slug }
      })
      return { ok: true, data: normalizeBotConnectorsConfig(config) }
    }
    const result = await webServerBots.readConnectors(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: normalizeBotConnectorsConfig(result.data) }
  })
}

/** Save a bot's connector bindings; the next chat picks them up. */
export function saveBotConnectors(
  slug: string,
  config: BotConnectorsConfig
): Promise<BotOutcome<BotConnectorsConfig>> {
  return run('connectors-save', async () => {
    if (isTauriContext()) {
      const saved = await invoke<BotConnectorsConfig>('bots_connectors_save', {
        request: { slug, config }
      })
      return { ok: true, data: normalizeBotConnectorsConfig(saved) }
    }
    const result = await webServerBots.saveConnectors(slug, config)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: normalizeBotConnectorsConfig(result.data) }
  })
}

/** Composio key custody state + connected accounts for this host. */
export function getComposioStatus(): Promise<BotOutcome<ComposioStatus>> {
  return run('composio-status', async () => {
    if (isTauriContext()) {
      const status = await invoke<ComposioStatus>('bots_composio_status')
      return {
        ok: true,
        data: { configured: Boolean(status?.configured), accounts: status?.accounts ?? [] }
      }
    }
    const result = await webServerBots.composioStatus()
    if (!result.success) return outcomeFailure(result)
    const status = result.data
    return {
      ok: true,
      data: { configured: Boolean(status?.configured), accounts: status?.accounts ?? [] }
    }
  })
}

/** Validate and save the Composio API key in the host's encrypted vault. */
export function saveComposioKey(apiKey: string): Promise<BotOutcome<ComposioStatus>> {
  return run('composio-key-save', async () => {
    if (isTauriContext()) {
      const status = await invoke<ComposioStatus>('bots_composio_key_save', {
        request: { apiKey }
      })
      return {
        ok: true,
        data: { configured: Boolean(status?.configured), accounts: status?.accounts ?? [] }
      }
    }
    const result = await webServerBots.saveComposioKey(apiKey)
    if (!result.success) return outcomeFailure(result)
    const status = result.data
    return {
      ok: true,
      data: { configured: Boolean(status?.configured), accounts: status?.accounts ?? [] }
    }
  })
}

/** Clear the stored Composio API key from the host's encrypted vault. */
export function deleteComposioKey(): Promise<BotOutcome<ComposioStatus>> {
  return run('composio-key-delete', async () => {
    if (isTauriContext()) {
      const status = await invoke<ComposioStatus>('bots_composio_key_delete')
      return {
        ok: true,
        data: { configured: Boolean(status?.configured), accounts: status?.accounts ?? [] }
      }
    }
    const result = await webServerBots.deleteComposioKey()
    if (!result.success) return outcomeFailure(result)
    const status = result.data
    return {
      ok: true,
      data: { configured: Boolean(status?.configured), accounts: status?.accounts ?? [] }
    }
  })
}

/** Ask Composio for the browser OAuth redirect link of one app slug. */
export function startComposioOAuth(
  appSlug: string,
  authConfigId?: string
): Promise<BotOutcome<ComposioOAuthLink>> {
  return run('composio-oauth-start', async () => {
    const request = {
      appSlug,
      ...(authConfigId?.trim() ? { authConfigId: authConfigId.trim() } : {})
    }
    if (isTauriContext()) {
      const link = await invoke<ComposioOAuthLink>('bots_composio_oauth_start', { request })
      return { ok: true, data: link }
    }
    const result = await webServerBots.startComposioOAuth(appSlug, authConfigId)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as ComposioOAuthLink }
  })
}

/** Opens the bot's own folder in the file manager. */
export function openBotFolder(slug: string): Promise<BotOutcome<string>> {
  return run('open-folder', async () => {
    if (isTauriContext()) {
      const folder = await invoke<string>('bots_open_folder', { request: { slug } })
      return { ok: true, data: folder }
    }
    const result = await webServerBots.openFolder(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? '' }
  })
}

/** The topic files under the bot's memory folder. */
export function listBotMemoryTopics(slug: string): Promise<BotOutcome<BotMemoryTopic[]>> {
  return run('memory', async () => {
    if (isTauriContext()) {
      const topics = await invoke<BotMemoryTopic[]>('bots_memory_topics', { request: { slug } })
      return { ok: true, data: topics }
    }
    const result = await webServerBots.memoryTopics(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Structured dated facts parsed from the bot's `MEMORY.md`. */
export function listBotMemoryEntries(slug: string): Promise<BotOutcome<BotMemoryEntry[]>> {
  return run('memory-entries', async () => {
    if (isTauriContext()) {
      const entries = await invoke<BotMemoryEntry[]>('bots_memory_entries', {
        request: { slug }
      })
      return { ok: true, data: entries }
    }
    const result = await webServerBots.listMemoryEntries(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Add one memory fact; the host also appends the matching change-log record. */
export function addBotMemoryEntry(
  slug: string,
  content: string
): Promise<BotOutcome<BotMemoryEntry>> {
  return run('memory-entry-add', async () => {
    if (isTauriContext()) {
      const entry = await invoke<BotMemoryEntry>('bots_memory_entry_add', {
        request: { slug, content }
      })
      return { ok: true, data: entry }
    }
    const result = await webServerBots.addMemoryEntry(slug, content)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as BotMemoryEntry }
  })
}

/** Edit one memory fact by its stable id. */
export function updateBotMemoryEntry(
  slug: string,
  id: string,
  content: string
): Promise<BotOutcome<BotMemoryEntry>> {
  return run('memory-entry-update', async () => {
    if (isTauriContext()) {
      const entry = await invoke<BotMemoryEntry>('bots_memory_entry_update', {
        request: { slug, id, content }
      })
      return { ok: true, data: entry }
    }
    const result = await webServerBots.updateMemoryEntry(slug, id, content)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as BotMemoryEntry }
  })
}

/** Delete one memory fact by its stable id. */
export function deleteBotMemoryEntry(
  slug: string,
  id: string
): Promise<BotOutcome<{ deleted: boolean }>> {
  return run('memory-entry-delete', async () => {
    if (isTauriContext()) {
      const result = await invoke<{ deleted: boolean }>('bots_memory_entry_delete', {
        request: { slug, id }
      })
      return { ok: true, data: result }
    }
    const result = await webServerBots.deleteMemoryEntry(slug, id)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? { deleted: false } }
  })
}

/** The bot's persisted `MEMORY.md` change log, newest first. */
export function listBotMemoryChangelog(
  slug: string
): Promise<BotOutcome<BotMemoryChangelogEntry[]>> {
  return run('memory-changelog', async () => {
    if (isTauriContext()) {
      const entries = await invoke<BotMemoryChangelogEntry[]>('bots_memory_changelog', {
        request: { slug }
      })
      return { ok: true, data: entries }
    }
    const result = await webServerBots.memoryChangelog(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Open the bot's `MEMORY.md` and return its local absolute path. */
export function openBotMemoryFile(slug: string): Promise<BotOutcome<{ path: string }>> {
  return run('memory-open-file', async () => {
    if (isTauriContext()) {
      const file = await invoke<{ path: string }>('bots_memory_open_file', {
        request: { slug }
      })
      return { ok: true, data: file }
    }
    const result = await webServerBots.openMemoryFile(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? { path: '' } }
  })
}

/** The skills the bot owns. */
export function listBotSkills(slug: string): Promise<BotOutcome<BotSkillEntry[]>> {
  return run('skills', async () => {
    if (isTauriContext()) {
      const skills = await invoke<BotSkillEntry[]>('bots_skills', { request: { slug } })
      return { ok: true, data: skills }
    }
    const result = await webServerBots.skills(slug)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data ?? [] }
  })
}

/** Read one of the bot's skill files. */
export function readBotSkill(slug: string, name: string): Promise<BotOutcome<BotSkillFile>> {
  return run('skill-read', async () => {
    if (isTauriContext()) {
      const file = await invoke<BotSkillFile>('bots_skill_read', { request: { slug, name } })
      return { ok: true, data: file }
    }
    const result = await webServerBots.readSkill(slug, name)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data }
  })
}

/** Write one of the bot's skill files, creating its folder. */
export function writeBotSkill(
  slug: string,
  name: string,
  content: string
): Promise<BotOutcome<BotSkillFile>> {
  return run('skill-write', async () => {
    if (isTauriContext()) {
      const file = await invoke<BotSkillFile>('bots_skill_write', {
        request: { slug, name, content }
      })
      return { ok: true, data: file }
    }
    const result = await webServerBots.writeSkill(slug, name, content)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data }
  })
}

/** What a session bound to this bot would carry as standing instructions. */
export function previewBot(
  slug: string,
  projectRoot?: string
): Promise<BotOutcome<InjectionPreview>> {
  return run('preview', async () => {
    if (isTauriContext()) {
      const preview = await invoke<InjectionPreview>('bots_preview', {
        request: { slug, ...(projectRoot ? { projectRoot } : {}) }
      })
      return { ok: true, data: preview }
    }
    const result = await webServerBots.preview(slug, projectRoot)
    if (!result.success) return outcomeFailure(result)
    return { ok: true, data: result.data as InjectionPreview }
  })
}

/** One line for the panel's footnote. */
export function botSummary(bot: BotView): string {
  const parts = [
    bot.engineBinding.kind === 'opencode-api' ? 'OpenCode API' : 'ACP agent',
    bot.memoryLines === 1 ? '1 memory line' : `${bot.memoryLines} memory lines`,
    bot.skills.length === 1 ? '1 skill' : `${bot.skills.length} skills`
  ]
  return parts.join(' · ')
}
