import type { PersistedModelCatalog } from '@shared/types/persistence.types'
import type { StoredAgentConfig } from '@/lib/acp-agents-persistence'
import type { AgentCapabilities, SessionConfigOption, SessionModelState } from '@/lib/acp-api'
import { canonicalAgentDisplayName } from '@/lib/agents/acp-registry'
import {
  canonicalAgentId,
  isLegacyAgentId,
  registryAgentIdFromConfigs,
  sameAgentId
} from '@/lib/agents/agent-aliases'
import { apiProviderEffectiveAgentId } from '@/lib/agents/provider-agent-sync'
import type { SupportedAcpAgentEntry } from '@/lib/agents/supported-acp-agents'
import { isApiProviderSchedulable } from '@/lib/api-provider-compat'
import type { ApiProviderView } from '@/lib/api-providers'
import { isOpenCodeConfig } from '@/lib/bot-model-binding'
import {
  flattenConfigOptionValues,
  isBinaryOnOffOption,
  isFastModeEnabled,
  MODEL_CATEGORY,
  sessionModelSnapshot,
  THOUGHT_LEVEL_CATEGORY
} from '../chat-input-bar-config'
import { type FavoriteKey, favoriteKey } from './favorite-models'

export {
  type SessionModelSnapshot,
  sessionModelSnapshot
} from '../chat-input-bar-config'

/** Tabs shown in the agent track before the rest go behind "More". */
export const MAX_VISIBLE_AGENT_TABS = 4
/** Value of `view` that shows the overflow agent list instead of a model list. */
export const MORE_AGENTS_VIEW = '\0more'

/**
 * A model row's accessible name, set as the row button's `aria-label`:
 * `<name>[ · <agent>]`. One string, not sr-only fragments: Chrome reads an
 * absolutely positioned sr-only span as its own block and puts a space before
 * it ("Opus , thinking High"). The name is trimmed, as agents can send edge
 * whitespace. The Thinking level is on the row's Edit button, not here.
 */
export function rowAccessibleName({
  name,
  agentName
}: {
  name: string
  /** Another agent's model: whose it is. */
  agentName?: string
}): string {
  const label = name.trim()
  return agentName && agentInRowName(agentName) ? `${label} · ${agentName}` : label
}

/**
 * Whether `rowAccessibleName` names the agent: any other agent's model does.
 * Callers pass this to `rowTooltipDescription` instead of parsing the name.
 */
export function agentInRowName(agentName?: string): boolean {
  return Boolean(agentName)
}

/**
 * The row's visual tooltip: the full model name first (a long name truncates in
 * the row), then the agent, then the description. Never part of the accessible
 * name; the row keeps `rowAccessibleName`.
 */
export function rowTooltip({
  name,
  agentName,
  details
}: {
  name: string
  agentName?: string
  details?: string
}): string {
  return [name.trim(), agentName, details].filter(Boolean).join('\n\n')
}

/**
 * What the row tooltip adds for screen readers: everything the row's
 * `aria-label` does not already say. The name is always there; the agent is
 * too when `agentInName` (`agentInRowName`), so it is left out rather than
 * read twice. A blank string, not '', when there is nothing more, since Radix
 * falls back to the visible text for a falsy label.
 */
export function rowTooltipDescription({
  agentName,
  agentInName,
  details
}: {
  agentName?: string
  /** The row's accessible name already names the agent. */
  agentInName: boolean
  details?: string
}): string {
  return [agentInName ? undefined : agentName, details].filter(Boolean).join('\n\n') || ' '
}

/** Whether the row tooltip says anything the row's name does not (else no `aria-describedby`). */
export function rowHasDescription(description: string): boolean {
  return description.trim() !== ''
}

/**
 * The active row's Edit button name. With a Thinking level the button shows
 * that level, so the name carries it (WCAG 2.5.3, label in name):
 * `Edit <name>, thinking <level>`. Without one it says what it edits:
 * `Edit <sections> for <name>`.
 */
export function editButtonAccessibleName({
  name,
  thinking,
  sections,
  inFavorites = false
}: {
  name: string
  /** The current Thinking level, as the button shows it. */
  thinking?: string
  /** What the flyout sets, e.g. `Thinking and Context`. */
  sections: string
  /**
   * The button sits on the Favorites copy of the row, so its name says so and
   * differs from the list row's. The level stays last: the visible text is in the name.
   */
  inFavorites?: boolean
}): string {
  const model = name.trim()
  const where = inFavorites ? ' in Favorites' : ''
  return thinking
    ? `Edit ${model}${where}, thinking ${thinking}`
    : `Edit ${sections} for ${model}${where}`
}

export interface CatalogModel {
  value: string
  name: string
  description?: string | null
}

/**
 * One agent's model list, from whichever surface the agent gives: its
 * `category: 'model'` config option (`source: 'config'`) or the native ACP
 * model state (`source: 'models'`).
 */
export interface ModelCatalog {
  /** The model config option id (`'model'` for the native model state). */
  id: string
  source: 'config' | 'models'
  options: CatalogModel[]
  currentValue: string | null
}

/**
 * What an agent advertised at `initialize`, one line per capability block,
 * for the tooltip on that agent's model rows. Text and stdio are the ACP
 * baseline every agent supports, so a line appears only when the agent sent
 * that block. Null when it sent neither.
 */
export function capabilitySummary(
  capabilities: AgentCapabilities | null | undefined
): string | null {
  const lines: string[] = []
  const prompt = capabilities?.promptCapabilities
  if (prompt) {
    const extras: string[] = []
    if (prompt.image) extras.push('Images')
    if (prompt.audio) extras.push('Audio (cannot attach yet)')
    if (prompt.embeddedContext) extras.push('Embedded context')
    lines.push(`Accepts: ${extras.length > 0 ? ['Text', ...extras].join(' · ') : 'Text only'}`)
  }
  const mcp = capabilities?.mcpCapabilities
  if (mcp) {
    const extras: string[] = []
    if (mcp.http) extras.push('HTTP')
    if (mcp.sse) extras.push('SSE')
    lines.push(
      `MCP servers: ${extras.length > 0 ? ['stdio', ...extras].join(' · ') : 'stdio only'}`
    )
  }
  return lines.length > 0 ? lines.join('\n') : null
}

export function catalogModels(option: SessionConfigOption): CatalogModel[] {
  return flattenConfigOptionValues(option).map(({ value, name, description }) => ({
    value,
    name,
    description: description ?? null
  }))
}

export function catalogFromSessionState(
  models: SessionModelState | null | undefined,
  configOptions: readonly SessionConfigOption[] | null | undefined
): ModelCatalog | null {
  const option = configOptions?.find(
    (o) =>
      o.category === 'model' && typeof o.currentValue === 'string' && (o.options?.length ?? 0) > 0
  )
  if (option) {
    return {
      id: option.id,
      source: 'config',
      options: catalogModels(option),
      currentValue: typeof option.currentValue === 'string' ? option.currentValue : null
    }
  }
  if (models && models.availableModels.length > 0) {
    return {
      id: 'model',
      source: 'models',
      options: models.availableModels.map((m) => ({
        value: m.modelId,
        name: m.name,
        description: m.description ?? null
      })),
      currentValue: models.currentModelId
    }
  }
  return null
}

/**
 * The configured base config id behind a bot's derived config key
 * (`<base>::bot:<slug>`), so a session running on a derived OpenCode config
 * still highlights the OpenCode tab and resolves its catalog.
 */
export function baseAgentConfigId(configId: string | null | undefined): string | null {
  if (!configId) return null
  const trimmed = configId.trim()
  if (!trimmed) return null
  return trimmed.replace(/::bot:[^:]+$/, '')
}

/**
 * Resolve a requested model id against the ids an agent or its saved catalog
 * advertises. Exact ids win; otherwise a single provider-prefixed/unprefixed
 * suffix match is accepted (`apip-x/gpt-5` ↔ `gpt-5`). Two competing prefixed
 * ids stay ambiguous (returns null) rather than switching to the wrong model.
 */
export function matchModelId(
  candidates: readonly (string | null | undefined)[],
  wanted: string | null | undefined
): string | null {
  const target = wanted?.trim()
  if (!target) return null
  const unique = [...new Set(candidates.filter((id): id is string => Boolean(id?.trim())))]
  if (unique.includes(target)) return target
  if (target.includes('/')) {
    const bare = unique.filter((id) => !id.includes('/') && target.endsWith(`/${id}`))
    return bare.length === 1 ? bare[0] : null
  }
  const prefixed = unique.filter((id) => id.includes('/') && id.endsWith(`/${target}`))
  return prefixed.length === 1 ? prefixed[0] : null
}

/** Current reasoning-effort option state of a session or options snapshot. */
export interface SessionThinkingSnapshot {
  optionId: string | null
  current: string | null
  options: { value: string; name: string }[]
}

export function thinkingOptionOf(
  options: readonly SessionConfigOption[] | null | undefined
): SessionConfigOption | null {
  return (
    options?.find(
      (option) => option.category === THOUGHT_LEVEL_CATEGORY || option.id === THOUGHT_LEVEL_CATEGORY
    ) ?? null
  )
}

export function sessionThinkingSnapshot(
  session:
    | {
        configOptions?: readonly SessionConfigOption[] | null
      }
    | null
    | undefined
): SessionThinkingSnapshot {
  const option = thinkingOptionOf(session?.configOptions)
  if (!option) return { optionId: null, current: null, options: [] }
  return {
    optionId: option.id,
    current: typeof option.currentValue === 'string' ? option.currentValue : null,
    options: flattenConfigOptionValues(option).map((item) => ({
      value: String(item.value),
      name: item.name || String(item.value)
    }))
  }
}

type OpenCodeProvider = Pick<
  ApiProviderView,
  'id' | 'name' | 'models' | 'enabled' | 'hasApiKey' | 'agentId' | 'effectiveAgentId'
>

/** True when the provider runs on the OpenCode agent body. */
function providerRunsOpenCode(provider: OpenCodeProvider): boolean {
  if (!isApiProviderSchedulable(provider)) return false
  const agentId = apiProviderEffectiveAgentId(provider)
  return sameAgentId(agentId, 'opencode') || canonicalAgentId(agentId) === 'opencode'
}

/**
 * Catalog options the user enabled for API providers bound to OpenCode, in
 * provider order. Only schedulable (enabled + key saved) providers count, and
 * only the models saved on the provider record (the user's chosen subset).
 */
export function enabledProviderCatalogOptions(
  providers: readonly OpenCodeProvider[]
): CatalogModel[] {
  const seen = new Set<string>()
  const out: CatalogModel[] = []
  for (const provider of providers) {
    if (!providerRunsOpenCode(provider)) continue
    for (const raw of provider.models ?? []) {
      const model = raw.trim()
      if (!model) continue
      const value = model.includes('/') ? model : `${provider.id}/${model}`
      if (seen.has(value)) continue
      seen.add(value)
      out.push({
        value,
        name: model.includes('/') ? model.slice(model.indexOf('/') + 1) : model,
        description: provider.name?.trim() || provider.id
      })
    }
  }
  return out
}

/**
 * The single catalog projection for an agent. For OpenCode, the list is
 * strictly the subset of enabled API-provider models: cached raw lists never
 * leak unchecked MiniMax/Bailian models into the picker. Other agents keep
 * their cached catalog unchanged.
 */
export function resolveAgentCatalog(
  cached: ModelCatalog | null,
  config: {
    id?: string | null
    name?: string
    templateId?: string | null
    command?: string | null
  } | null,
  providers: readonly OpenCodeProvider[]
): ModelCatalog | null {
  if (
    !config ||
    !isOpenCodeConfig({
      id: config.id ?? '',
      name: config.name ?? '',
      templateId: config.templateId,
      command: config.command
    }) ||
    providers.length === 0
  ) {
    return cached
  }
  const enabled = enabledProviderCatalogOptions(providers)
  const enabledIds = enabled.map((option) => option.value)
  const cachedMatch = (model: CatalogModel): CatalogModel | null => {
    const matched = matchModelId(enabledIds, model.value)
    if (!matched) return null
    if (model.value === matched) return model
    return { ...model, value: matched }
  }
  const options: CatalogModel[] = []
  const seen = new Set<string>()
  for (const providerOption of enabled) {
    const fromCache = cached?.options
      .map(cachedMatch)
      .find((model): model is CatalogModel => model?.value === providerOption.value)
    const chosen = fromCache ?? providerOption
    if (seen.has(chosen.value)) continue
    seen.add(chosen.value)
    options.push(chosen)
  }
  for (const model of cached?.options ?? []) {
    const matched = cachedMatch(model)
    if (!matched || seen.has(matched.value)) continue
    seen.add(matched.value)
    options.push(matched)
  }
  return {
    id: cached?.id ?? MODEL_CATEGORY,
    source: cached?.source ?? 'models',
    options,
    currentValue: cached?.currentValue ?? null
  }
}

/**
 * Build the `SessionConfigOption` shape `AgentModelSelector` expects from a
 * resolved catalog. Shared by Bot settings and chat so both entries list the
 * same models, current selection and empty state.
 */
export function modelOptionFromCatalog(
  catalog: ModelCatalog | null,
  selectedModelId?: string | null
): { option: SessionConfigOption | null; source: 'config' | 'models' | null } {
  if (!catalog) return { option: null, source: null }
  const options = catalog.options.map((item) => ({
    value: item.value,
    name: item.name,
    description: item.description ?? null
  }))
  const selected = selectedModelId?.trim() || null
  const currentValue = selected ?? catalog.currentValue ?? options[0]?.value ?? ''
  return {
    source: catalog.source,
    option: {
      id: catalog.id || MODEL_CATEGORY,
      name: 'Model',
      type: 'select',
      category: MODEL_CATEGORY,
      currentValue,
      options
    }
  }
}

/** Effort levels that fit one row; more wrap into two rows. */
const MAX_EFFORT_ROW = 4

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b)
}

/**
 * Grid for an effort switcher: one row up to 4 levels, else two rows (the
 * first row gets the extra level). Each row fills the full width, so 5 levels
 * are 3 + 2 on a 6-column grid.
 */
export function effortGrid(count: number): { columns: number; spans: number[] } {
  if (count <= MAX_EFFORT_ROW) return { columns: count, spans: Array(count).fill(1) }
  const first = Math.ceil(count / 2)
  const second = count - first
  const columns = (first * second) / gcd(first, second)
  return {
    columns,
    spans: Array.from({ length: count }, (_, i) => (i < first ? columns / first : columns / second))
  }
}

/** The session options a saved model list stands for: its models, model and effort option. */
export function optionsFromPersisted(saved: PersistedModelCatalog): {
  models: SessionModelState | null
  configOptions: SessionConfigOption[]
} {
  const configOptions: SessionConfigOption[] = []
  if (saved.modelOption) {
    configOptions.push({ ...saved.modelOption, category: 'model', type: 'select' })
  }
  if (saved.thoughtOption) {
    configOptions.push({ ...saved.thoughtOption, category: 'thought_level', type: 'select' })
  }
  return {
    models: saved.models,
    configOptions
  }
}

export function catalogFromPersisted(
  saved: PersistedModelCatalog | null | undefined
): ModelCatalog | null {
  if (!saved) return null
  const { models, configOptions } = optionsFromPersisted(saved)
  return catalogFromSessionState(models, configOptions)
}

/**
 * The id `armAgentSwitch` accepts: the STORE's `agentConfigs` id. A resolved
 * entry's `configId` can diverge for imported custom agents (the resolver
 * prefers `config.configId ?? config.id` when merging), so ready entries arm
 * by the stored id whenever the entry carries a config; catalog-only ids keep
 * their registry configId (an install/save lands them in `agentConfigs`).
 * Null when the entry cannot be armed at all (unknown config).
 */
export function armableConfigId(
  entry: SupportedAcpAgentEntry,
  agentConfigs: readonly { id: string }[]
): string | null {
  const candidate = entry.config?.id ?? entry.configId
  return agentConfigs.some((c) => c.id === candidate) ? candidate : null
}

/** Why an agent cannot be used from the selector, or null when it can. */
export function entryDisableReason(entry: SupportedAcpAgentEntry): string | null {
  if (entry.selectionUnavailableReason) return entry.selectionUnavailableReason
  if (entry.status === 'manual-install') {
    return entry.unavailableReason ?? 'Manual install required'
  }
  if (entry.status === 'unavailable') {
    return entry.unavailableReason ?? 'Not available on this platform'
  }
  if (entry.status === 'needs-runtime') {
    return entry.unavailableReason ?? 'Runtime missing'
  }
  return null
}

export interface AgentTab {
  /** The id the selector arms and keys model lists by. */
  configId: string
  name: string
  config: StoredAgentConfig | null
  entry: SupportedAcpAgentEntry | null
}

/**
 * The id a tab click should show. When the tab is the chat's agent, keep the
 * chat's saved id so the panel does not treat the canonical id as a switch.
 */
export function agentTabViewId(tab: AgentTab, currentConfigId: string | null): string {
  if (currentConfigId && agentTabSelected(tab, currentConfigId)) return currentConfigId
  return tab.configId
}

/** True when this tab is the agent named by `configId`, including a legacy alias or bot-derived key. */
export function agentTabSelected(tab: AgentTab, configId: string | null): boolean {
  if (!configId) return false
  const baseConfigId = baseAgentConfigId(configId) ?? configId
  if (tab.configId === configId || tab.config?.id === configId) return true
  if (baseConfigId !== configId) {
    if (tab.configId === baseConfigId || tab.config?.id === baseConfigId) return true
    if (sameAgentId(tab.configId, baseConfigId)) return true
    if (tab.config != null && sameAgentId(tab.config.id, baseConfigId)) return true
  }
  if (sameAgentId(tab.configId, configId)) return true
  if (tab.config != null && sameAgentId(tab.config.id, configId)) return true
  // A registry tab's bare row id serves a legacy chat id. A custom tab that
  // reused that bare id stays a different agent.
  const registryId = registryAgentIdFromConfigs(tab.config?.id, tab.configId)
  const wantedId = isLegacyAgentId(configId) ? configId : baseConfigId
  return (
    tab.entry != null &&
    registryId != null &&
    isLegacyAgentId(wantedId) &&
    registryId === canonicalAgentId(wantedId) &&
    tab.entry.id === canonicalAgentId(wantedId)
  )
}

function tabFromEntry(
  entry: SupportedAcpAgentEntry,
  agentConfigs: readonly StoredAgentConfig[]
): AgentTab {
  const configId = armableConfigId(entry, agentConfigs) ?? entry.configId
  return {
    configId,
    name: entry.config?.name ?? entry.agent.name,
    config: entry.config ?? agentConfigs.find((c) => c.id === configId) ?? null,
    entry
  }
}

/**
 * Every agent as a tab, in catalog order, plus a stored-config tab for the
 * current, armed, or viewed agent when the catalog has not listed it yet.
 */
function allAgentTabs({
  currentConfigId,
  armedConfigId,
  viewConfigId,
  entries,
  agentConfigs,
  purpose = 'history'
}: AgentTabSource): {
  all: AgentTab[]
  pinnedTab: (configId: string | null) => AgentTab | null
} {
  const all = entries.map((entry) => tabFromEntry(entry, agentConfigs))
  const byId = new Map(all.map((tab) => [tab.configId, tab]))
  const pinnedTab = (configId: string | null): AgentTab | null => {
    if (!configId) return null
    const found = all.find((tab) => agentTabSelected(tab, configId))
    if (found) return found
    // A new default-config or scheduling surface must never synthesize an
    // executable tab for an agent the availability filter removed. Only a
    // historical display keeps the saved agent read-only.
    if (purpose !== 'history') return null
    const config = agentConfigs.find((c) => c.id === configId)
    return config
      ? {
          configId,
          name: canonicalAgentDisplayName(config.id, config.name),
          config,
          entry: null
        }
      : null
  }
  const extra: AgentTab[] = []
  for (const id of [currentConfigId, armedConfigId, viewConfigId]) {
    const tab = pinnedTab(id)
    if (
      tab &&
      !byId.has(tab.configId) &&
      !all.some((existing) => agentTabSelected(existing, tab.configId)) &&
      !extra.some((existing) => agentTabSelected(existing, tab.configId))
    ) {
      extra.push(tab)
    }
  }
  return { all: [...all, ...extra], pinnedTab }
}

interface AgentTabSource {
  currentConfigId: string | null
  armedConfigId: string | null
  viewConfigId: string | null
  entries: readonly SupportedAcpAgentEntry[]
  agentConfigs: readonly StoredAgentConfig[]
  /** `history` may pin the saved agent read-only; config/schedule never pin. */
  purpose?: 'default-config' | 'history' | 'schedule'
}

/**
 * Split agents into the visible tab track and the "More" list. The current
 * agent is always first, then the armed target, then other ready agents in
 * catalog order, up to `max` tabs. An agent opened from "More"
 * takes the last free slot so its tab shows as selected. (V1 panel.)
 */
export function buildAgentTabs({
  max = MAX_VISIBLE_AGENT_TABS,
  ...source
}: AgentTabSource & { max?: number }): { visible: AgentTab[]; overflow: AgentTab[] } {
  const { currentConfigId, armedConfigId, viewConfigId, entries, agentConfigs } = source
  void source.purpose
  const { pinnedTab } = allAgentTabs(source)
  const all = entries.map((entry) => tabFromEntry(entry, agentConfigs))
  const visible: AgentTab[] = []
  const push = (tab: AgentTab | null): void => {
    if (tab && !visible.some((t) => t.configId === tab.configId)) visible.push(tab)
  }
  push(pinnedTab(currentConfigId))
  push(pinnedTab(armedConfigId))
  for (const tab of all) {
    if (visible.length >= max) break
    if (isInstalledTab(tab) && tab.entry && armableConfigId(tab.entry, agentConfigs)) push(tab)
  }
  const viewTab = pinnedTab(viewConfigId)
  if (viewTab && !visible.some((t) => t.configId === viewTab.configId)) {
    const pinned = new Set([currentConfigId, armedConfigId])
    if (visible.length >= max) {
      for (let i = visible.length - 1; i >= 0; i--) {
        if (pinned.has(visible[i].configId)) continue
        visible.splice(i, 1)
        break
      }
    }
    push(viewTab)
  }
  const shown = new Set(visible.map((t) => t.configId))
  return { visible, overflow: all.filter((tab) => !shown.has(tab.configId)) }
}

/**
 * Installed on this machine, from A1's authoritative `installed` flag and
 * `ready` status (never `installed: false` npx/uvx packages or
 * `install-required` / `needs-runtime` / `manual-install` / `unavailable`).
 * A tab with no registry entry is a stored custom agent, so it is installed.
 */
export function isInstalledTab(tab: AgentTab): boolean {
  return tab.entry
    ? tab.entry.installed !== false && tab.entry.status === 'ready'
    : tab.config != null
}

/**
 * What choosing an agent does, which sets where the pickers list it: `ready`
 * shows its models, `setup` needs its config saved first (the store rejects
 * arming an agent with no stored config), `install` needs installing first.
 * The V2 pickers in chat and the launcher classify alike, so both show the
 * same tabs.
 */
export type AgentGroup = 'ready' | 'setup' | 'install'

/** The groups in list order, with the heading each one shows under. */
export const AGENT_GROUPS: ReadonlyArray<{ group: AgentGroup; label: string }> = [
  { group: 'ready', label: 'Ready' },
  { group: 'setup', label: 'Needs setup' },
  { group: 'install', label: 'Install' }
]

const GROUP_RANK: Record<AgentGroup, number> = { ready: 0, setup: 1, install: 2 }

/**
 * The one classification behind the desktop tabs, its "More" list and the
 * mobile provider list. An installed current agent counts as `ready`: the
 * launcher can have one selected before its config is stored (first run).
 */
export function agentGroup(
  tab: AgentTab,
  agentConfigs: readonly { id: string }[],
  currentConfigId: string | null
): AgentGroup {
  if (!isInstalledTab(tab)) return 'install'
  if (
    tab.entry &&
    armableConfigId(tab.entry, agentConfigs) === null &&
    !agentTabSelected(tab, currentConfigId)
  ) {
    return 'setup'
  }
  return 'ready'
}

export interface AgentTabGroup {
  group: AgentGroup
  label: string
  tabs: AgentTab[]
}

/** `tabs` bucketed by group, in `AGENT_GROUPS` order, each keeping its input order; empty groups dropped. */
export function groupAgentTabs(
  tabs: readonly AgentTab[],
  groupOf: (tab: AgentTab) => AgentGroup
): AgentTabGroup[] {
  return AGENT_GROUPS.map(({ group, label }) => ({
    group,
    label,
    tabs: tabs.filter((tab) => groupOf(tab) === group)
  })).filter(({ tabs: inGroup }) => inGroup.length > 0)
}

/**
 * The V2 agent order: ready agents, then those that need setup, then those
 * that need installing, each A to Z by name (case- and accent-insensitive).
 * It ignores which agent is current, armed, or viewed, so choosing an agent
 * never moves its tab.
 */
export function orderAgentTabs(
  tabs: readonly AgentTab[],
  groupOf: (tab: AgentTab) => AgentGroup
): AgentTab[] {
  return tabs
    .map((tab, index) => ({ tab, index, rank: GROUP_RANK[groupOf(tab)] }))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.tab.name.localeCompare(b.tab.name, undefined, { sensitivity: 'base' }) ||
        a.index - b.index
    )
    .map(({ tab }) => tab)
}

/**
 * Fill `capacity` slots with tabs in `orderAgentTabs` order. Only ready agents
 * get a tab. When every agent is ready and fits there is no "More"; otherwise
 * the last slot is "More" and holds the rest, in the same order. With no ready
 * agent the track is "More" alone.
 */
export function splitAgentTabs(
  ordered: readonly AgentTab[],
  capacity: number,
  groupOf: (tab: AgentTab) => AgentGroup
): { visible: AgentTab[]; overflow: AgentTab[] } {
  const slots = Math.max(1, Math.floor(capacity))
  const firstNotReady = ordered.findIndex((tab) => groupOf(tab) !== 'ready')
  const ready = firstNotReady < 0 ? ordered.length : firstNotReady
  if (ready === ordered.length && ordered.length <= slots) {
    return { visible: [...ordered], overflow: [] }
  }
  const shown = Math.min(ready, slots - 1)
  return { visible: ordered.slice(0, shown), overflow: ordered.slice(shown) }
}

/** V2: every agent in `orderAgentTabs` order, split to fill `capacity` slots. */
export function stableAgentTabs(source: AgentTabSource & { capacity: number }): {
  visible: AgentTab[]
  overflow: AgentTab[]
} {
  const groupOf = (tab: AgentTab): AgentGroup =>
    agentGroup(tab, source.agentConfigs, source.currentConfigId)
  return splitAgentTabs(orderAgentTabs(allAgentTabs(source).all, groupOf), source.capacity, groupOf)
}

/**
 * Slots in a track of `length` px whose tabs are `pitch` px apart, after
 * `padding` px of insets.
 */
export function tabTrackCapacity(length: number, pitch: number, padding = 0): number {
  return Math.max(1, Math.floor((length - padding) / pitch))
}

/**
 * The rail's Tailwind classes, the one source for its geometry: SelectorPanelV2
 * renders these and AGENT_TRACK derives its px from them.
 */
export const AGENT_TRACK_CLASS = {
  /** The list's height cap; the rail runs beside it. */
  listMaxHeight: 'max-h-72',
  /** The rail's top and bottom inset. */
  railPadding: 'py-1',
  /** Rail tabs are squares, as tall as a list row. */
  railTab: 'size-7',
  railTabTouch: 'size-11',
  /** Top-strip tabs: a 16px glyph with 10px either side; 44 on touch. */
  stripTab: 'w-9',
  stripTabTouch: 'w-11'
} as const

/** px of a class on Tailwind's default 4px spacing scale: `size-7` is 28. */
export function spacingPx(className: string): number {
  const step = Number(className.slice(className.lastIndexOf('-') + 1))
  if (!Number.isFinite(step)) throw new Error(`Not a spacing class: ${className}`)
  return step * 4
}

/** V2 track geometry, in px. */
export const AGENT_TRACK = {
  listMaxHeight: spacingPx(AGENT_TRACK_CLASS.listMaxHeight),
  /** `py-*` insets both ends. */
  railPadding: 2 * spacingPx(AGENT_TRACK_CLASS.railPadding),
  railPitch: spacingPx(AGENT_TRACK_CLASS.railTab),
  railPitchTouch: spacingPx(AGENT_TRACK_CLASS.railTabTouch),
  /** The desktop panel's `w-75`, less the strip's `px-1`. */
  stripWidth: 300,
  stripPadding: 8,
  stripPaddingTouch: 24,
  stripPitch: spacingPx(AGENT_TRACK_CLASS.stripTab),
  stripPitchTouch: spacingPx(AGENT_TRACK_CLASS.stripTabTouch),
  /** Top strip on touch before its width is measured: the old 4 tabs + More. */
  stripFallbackSlots: 5
} as const

/**
 * Slots in the V2 agent track, "More" included. The rail runs the fixed list
 * height, so it is computed; the top strip on touch spans the sheet, so it
 * takes the measured panel width (null until measured).
 */
export function agentTrackCapacity({
  rail,
  touch,
  width
}: {
  rail: 'top' | 'left'
  touch: boolean
  width: number | null
}): number {
  const t = AGENT_TRACK
  if (rail === 'left') {
    return tabTrackCapacity(t.listMaxHeight, touch ? t.railPitchTouch : t.railPitch, t.railPadding)
  }
  if (!touch) return tabTrackCapacity(t.stripWidth, t.stripPitch, t.stripPadding)
  return width
    ? tabTrackCapacity(width, t.stripPitchTouch, t.stripPaddingTouch)
    : t.stripFallbackSlots
}

/** Case-insensitive match on a model's name, id, and description. */
export function modelMatches(model: CatalogModel, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return [model.name, model.value, model.description ?? ''].join(' ').toLowerCase().includes(q)
}

/**
 * Categories a context-window option arrives under. ACP reserves
 * `model_config` for "context size or speed"; agents that predate it send
 * `other`. A missing category is allowed too: ACP makes categories optional.
 */
const CONTEXT_OPTION_CATEGORIES: ReadonlySet<string> = new Set(['model_config', 'other'])
/** `context`, `context_window`, `contextWindow`, `context-size`, … */
const CONTEXT_OPTION_ID = /^context(?:[_-]?(?:window|size))?$/i

/**
 * Whether an agent config option picks the context window (Cursor's
 * `context`: 300K | 1M, or 256K | 500K on some models). Matches the option
 * id and category only, never a value label: the values change per model and
 * the view renders whatever the agent sends.
 */
export function isContextOption(option: SessionConfigOption): boolean {
  if (option.type !== 'select') return false
  if (option.category != null && !CONTEXT_OPTION_CATEGORIES.has(option.category)) return false
  if (!CONTEXT_OPTION_ID.test(option.id)) return false
  return flattenConfigOptionValues(option).length > 0
}

/** The first context-window option, and the options left over. */
export function splitContextOption(options: readonly SessionConfigOption[]): {
  context: SessionConfigOption | null
  rest: SessionConfigOption[]
} {
  const index = options.findIndex(isContextOption)
  if (index < 0) return { context: null, rest: [...options] }
  return { context: options[index], rest: options.filter((_, i) => i !== index) }
}

/**
 * The favorite key for a model on an agent with its option snapshot, or null
 * when the agent cannot be armed.
 */
export function favoriteFor(
  entry: SupportedAcpAgentEntry,
  agentConfigs: readonly { id: string }[],
  modelId: string,
  options?: Record<string, string>
): FavoriteKey | null {
  const configId = armableConfigId(entry, agentConfigs)
  return configId ? favoriteKey(configId, modelId, options) : null
}

/** Option ids that name an effort level, for a snapshot whose agent's options are unknown. */
const EFFORT_OPTION_ID = /effort|thought|thinking|reasoning/i
/** An on/off value, as stored for a switch whose option is unknown. */
const ON_OFF_VALUE = /^(true|false|on|off|enabled|disabled)$/i
const ON_VALUE = /^(true|on|enabled)$/i

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/** A value as its option names it, else title-cased. */
function valueName(option: SessionConfigOption | undefined, value: string): string {
  const named = option
    ? flattenConfigOptionValues(option)
        .find((entry) => entry.value === value)
        ?.name.trim()
    : undefined
  return named || titleCase(value)
}

/**
 * The effort a favorite's snapshot holds, as its option names it ("High"),
 * or null. The agent's `thought_level` option says which entry is effort;
 * without it an effort-like option id with a non-on/off value is read.
 */
export function snapshotEffortLabel(
  options: Record<string, string> | undefined,
  agentOptions: readonly SessionConfigOption[]
): string | null {
  if (!options) return null
  const effortOption = agentOptions.find((o) => o.category === THOUGHT_LEVEL_CATEGORY)
  const optionId = effortOption
    ? effortOption.id
    : Object.keys(options).find(
        (id) => EFFORT_OPTION_ID.test(id) && !ON_OFF_VALUE.test(options[id] ?? '')
      )
  const value = optionId ? options[optionId] : undefined
  return value === undefined ? null : valueName(effortOption, value)
}

/** One snapshot value in a label: "Fast" for an On switch, nothing for Off, else the value's name. */
function snapshotValueLabel(
  option: SessionConfigOption | undefined,
  optionId: string,
  value: string
): string | null {
  const onOff = option ? isBinaryOnOffOption(option) : ON_OFF_VALUE.test(value)
  if (!onOff) return valueName(option, value)
  const on = option ? isFastModeEnabled(option, value) : ON_VALUE.test(value)
  if (!on) return null
  const name = option?.name.trim() || titleCase(optionId)
  return /fast/i.test(name) ? 'Fast' : name
}

/**
 * Favorites to show, in the given (starred) order, with the model each points
 * at and the label its snapshot reads as: the effort ("High"), plus what sets
 * it apart when another favorite of the model has the same effort ("High ·
 * Fast"). A favorite whose agent is not installed, has no known list, or no
 * longer offers the model is HIDDEN: the store keeps it, so a reinstall
 * brings it back.
 */
export function resolveFavorites<F extends FavoriteKey>(
  favorites: readonly F[],
  catalogOf: (configId: string) => ModelCatalog | null,
  installed: (configId: string) => boolean = () => true,
  optionsOf: (configId: string) => readonly SessionConfigOption[] = () => []
): Array<F & { model: CatalogModel; label: string | null }> {
  const shown = favorites.flatMap((favorite) => {
    if (!installed(favorite.configId)) return []
    const model = catalogOf(favorite.configId)?.options.find((m) => m.value === favorite.modelId)
    if (!model) return []
    const label = snapshotEffortLabel(favorite.options, optionsOf(favorite.configId))
    return [{ ...favorite, model, label }]
  })
  return shown.map((entry) => {
    const twins = shown.filter(
      (other) =>
        other !== entry &&
        other.configId === entry.configId &&
        other.modelId === entry.modelId &&
        other.label === entry.label
    )
    if (twins.length === 0) return entry
    const differing = new Set(
      twins.flatMap((twin) =>
        Object.keys({ ...twin.options, ...entry.options }).filter(
          (id) => twin.options?.[id] !== entry.options?.[id]
        )
      )
    )
    const agentOptions = optionsOf(entry.configId)
    const extras = [...differing].sort().flatMap((id) => {
      const value = entry.options?.[id]
      const extra =
        value === undefined
          ? null
          : snapshotValueLabel(
              agentOptions.find((o) => o.id === id),
              id,
              value
            )
      return extra ? [extra] : []
    })
    return { ...entry, label: [entry.label, ...extras].filter(Boolean).join(' · ') || null }
  })
}

/** A Favorites row's name: the model, then its snapshot's label ("Opus · High"). */
export function favoriteRowName(name: string, label: string | null): string {
  return label ? `${name.trim()} · ${label}` : name.trim()
}

/**
 * True when every snapshot value is live now. A snapshot option the loaded
 * options lack does not match.
 */
export function snapshotMatches(
  options: Record<string, string> | undefined,
  live: Record<string, string>
): boolean {
  // Before the live options load there is nothing to differ from.
  if (Object.keys(live).length === 0) return true
  return Object.entries(options ?? {}).every(([optionId, value]) => live[optionId] === value)
}
