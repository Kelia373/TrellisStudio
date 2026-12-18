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

export interface EngineBinding {
  kind: EngineKind
  agentId?: string | null
  providerId?: string | null
  model?: string | null
  /** Reasoning effort (`thought_level` config value, e.g. `high`) a chat starts on. */
  thoughtLevel?: string | null
}

export type MemoryMode = 'trellis' | 'native' | 'off'
export type McpMode = 'inherit' | 'isolated'
export type SkillMode = 'inherit' | 'isolated'
export type PermissionBias = 'same-as-chat' | 'ask' | 'full-access'

/** Map legacy bot.json permission values to the current three tiers. */
export function normalizePermissionBias(raw: unknown): PermissionBias {
  if (raw === 'ask' || raw === 'read-only') return 'ask'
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
  /** Where a chat starts when no workspace is named. */
  defaultWorkingDir?: string | null
}

/** A bot with the state of its files, as the list shows it. */
export interface BotView extends BotMeta {
  soulBytes: number
  /** The bot own folder on this host. */
  folderPath: string
  memoryLines: number
  skills: string[]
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
