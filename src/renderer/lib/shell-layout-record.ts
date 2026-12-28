/**
 * Shell-layout record (shell revamp AD-4): the persisted shape, defaults,
 * resize bounds and the load-time sanitizer. Pure and dependency-free so both
 * `stores/shell-layout-store.ts` and `lib/shell-layout-migration.ts` can use
 * it without importing each other.
 */

import { type BotSettingsPage, isBotSettingsPage } from '@/lib/bot-settings-pages'
import {
  BOT_SIDE_VIEWS,
  PROJECT_SIDE_VIEWS,
  parseWorkspaceTarget,
  resolveWorkspaceCapabilities,
  WORKSPACE_SIDE_VIEWS,
  type WorkspaceSideView
} from '@/lib/workspace-target'

/**
 * Version 2 replaced `graphHeight` (the docked Graph is gone) with
 * `gitHistoryDetailWidth`. The sanitizer drops unknown fields, so a version 1
 * record loads as is; a build that only knows version 1 reads version 2 as
 * newer and leaves it alone.
 *
 * Version 3 (Sidebar V2) retired the `chats` view: chats live in the Rail,
 * and the right panel shows Explorer, Changes or GitHub. An older record is
 * upgraded by `upgradeShellLayoutRecord` (`shell-layout-migration.ts`).
 */
export const SHELL_LAYOUT_VERSION = 3

/**
 * Views the right panel remembers per workspace. SSH is a mode, never a last
 * view.
 *
 * Project view (in strip order): Explorer, Notes, Changes (Git), GitHub.
 * Bot view: Explorer (the bot's folder), Notes, Home, Connectors, Chats —
 * never Git/GitHub. `home`, `connectors` and `chats` are bot-only; a project
 * row carrying one of them (or a bot row carrying changes/github) is dropped
 * on read and resolves to Explorer. `notes` joined after v3 shipped: an older
 * build drops it on read (unknown tabs are skipped), so no version bump.
 */
export const SHELL_PROJECT_COLUMN_TABS = PROJECT_SIDE_VIEWS
export const SHELL_BOT_COLUMN_TABS = BOT_SIDE_VIEWS
export const SHELL_LAST_COLUMN_TABS = WORKSPACE_SIDE_VIEWS
export type ShellLastColumnTab = WorkspaceSideView

export interface ShellLayoutBounds {
  min: number
  max: number
  default: number
}

export const SHELL_LAYOUT_BOUNDS = {
  railWidth: { min: 180, max: 360, default: 248 },
  sidePanelWidth: { min: 220, max: 560, default: 340 },
  sshSectionHeight: { min: 48, max: 400, default: 140 },
  gitHistoryDetailWidth: { min: 320, max: 560, default: 400 },
  /** The chat reading column; the rendered width clamps again to the pane. */
  chatColumnWidth: { min: 400, max: 1200, default: 768 }
} as const satisfies Record<string, ShellLayoutBounds>

export interface ShellLayoutRecord {
  version: number
  railExpanded: boolean
  railWidth: number
  sidePanelVisible: boolean
  sidePanelWidth: number
  sshSectionVisible: boolean
  sshSectionHeight: number
  gitHistoryDetailWidth: number
  /** User preference for the chat reading column (px); auto-clamped to the pane. */
  chatColumnWidth: number
  /** Per-workspace right-panel open state; `sidePanelVisible` is the default. */
  sidePanelVisibleByProject: Record<string, boolean>
  /** Bot Settings subpage remembered for each Bot workspace. */
  botSettingsPageByProject: Record<string, BotSettingsPage>
  lastColumnTabByProject: Record<string, ShellLastColumnTab>
  /** Normalized working-copy path (a key, not a cwd) per project. */
  worktreePickByProject: Record<string, string>
  /** Projects whose chat list under the Rail row is collapsed (only `true` is stored). */
  chatsHiddenByProject: Record<string, true>
}

export function defaultShellLayoutRecord(): ShellLayoutRecord {
  return {
    version: SHELL_LAYOUT_VERSION,
    railExpanded: true,
    railWidth: SHELL_LAYOUT_BOUNDS.railWidth.default,
    // The main screen opens without the right panel (Paper 2.2).
    sidePanelVisible: false,
    sidePanelWidth: SHELL_LAYOUT_BOUNDS.sidePanelWidth.default,
    sshSectionVisible: true,
    sshSectionHeight: SHELL_LAYOUT_BOUNDS.sshSectionHeight.default,
    gitHistoryDetailWidth: SHELL_LAYOUT_BOUNDS.gitHistoryDetailWidth.default,
    chatColumnWidth: SHELL_LAYOUT_BOUNDS.chatColumnWidth.default,
    lastColumnTabByProject: {},
    sidePanelVisibleByProject: {},
    botSettingsPageByProject: {},
    worktreePickByProject: {},
    chatsHiddenByProject: {}
  }
}

/** Rounds and clamps a finite number to `bounds`; anything else is the default. */
export function clampToBounds(value: unknown, bounds: ShellLayoutBounds): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return bounds.default
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(value)))
}

export function isShellLastColumnTab(value: unknown): value is ShellLastColumnTab {
  return typeof value === 'string' && (SHELL_LAST_COLUMN_TABS as readonly string[]).includes(value)
}

/** Whether `tab` is one of the right-panel views the workspace may show. */
export function isColumnTabAllowed(tab: ShellLastColumnTab, workspaceId: string): boolean {
  const capabilities = resolveWorkspaceCapabilities(parseWorkspaceTarget(workspaceId))
  return capabilities.sideViews.includes(tab)
}

/** The tab a workspace actually shows: an invalid remembered view falls back to Explorer. */
export function resolveColumnTab(
  workspaceId: string,
  tab: ShellLastColumnTab | undefined
): ShellLastColumnTab {
  return tab && isColumnTabAllowed(tab, workspaceId) ? tab : 'explorer'
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTrue(value: unknown): value is true {
  return value === true
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Keeps entries whose key is a safe non-empty string and whose value passes `accept`. */
function sanitizeMap<T extends string | boolean | true>(
  value: unknown,
  accept: (entry: unknown) => entry is T
): Record<string, T> {
  const out: Record<string, T> = {}
  if (!isRecordObject(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (key === '' || key === '__proto__') continue
    if (accept(entry)) out[key] = entry
  }
  return out
}

function sanitizeBotSettingsPages(value: unknown): Record<string, BotSettingsPage> {
  const out: Record<string, BotSettingsPage> = {}
  if (!isRecordObject(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (key === '' || key === '__proto__') continue
    if (parseWorkspaceTarget(key).kind !== 'bot') continue
    if (isBotSettingsPage(entry)) out[key] = entry
  }
  return out
}

function sanitizeLastColumnTabs(value: unknown): Record<string, ShellLastColumnTab> {
  const out: Record<string, ShellLastColumnTab> = {}
  if (!isRecordObject(value)) return out
  for (const [key, entry] of Object.entries(value)) {
    if (key === '' || key === '__proto__') continue
    if (!isShellLastColumnTab(entry)) continue
    // Bot-only views never belong to a project row (and vice versa): drop so
    // the workspace resolves to Explorer instead of showing an empty panel.
    if (!isColumnTabAllowed(entry, key)) continue
    out[key] = entry
  }
  return out
}

/**
 * Builds a valid record from untrusted persisted data: every number is
 * clamped, bad map entries are dropped, unknown fields are ignored, and
 * `version` is always the current one (callers reject newer versions first).
 */
export function sanitizeShellLayout(raw: unknown): ShellLayoutRecord {
  const defaults = defaultShellLayoutRecord()
  if (!isRecordObject(raw)) return defaults
  return {
    version: SHELL_LAYOUT_VERSION,
    railExpanded: booleanOr(raw.railExpanded, defaults.railExpanded),
    railWidth: clampToBounds(raw.railWidth, SHELL_LAYOUT_BOUNDS.railWidth),
    sidePanelVisible: booleanOr(raw.sidePanelVisible, defaults.sidePanelVisible),
    sidePanelWidth: clampToBounds(raw.sidePanelWidth, SHELL_LAYOUT_BOUNDS.sidePanelWidth),
    sshSectionVisible: booleanOr(raw.sshSectionVisible, defaults.sshSectionVisible),
    sshSectionHeight: clampToBounds(raw.sshSectionHeight, SHELL_LAYOUT_BOUNDS.sshSectionHeight),
    gitHistoryDetailWidth: clampToBounds(
      raw.gitHistoryDetailWidth,
      SHELL_LAYOUT_BOUNDS.gitHistoryDetailWidth
    ),
    chatColumnWidth: clampToBounds(raw.chatColumnWidth, SHELL_LAYOUT_BOUNDS.chatColumnWidth),
    lastColumnTabByProject: sanitizeLastColumnTabs(raw.lastColumnTabByProject),
    sidePanelVisibleByProject: sanitizeMap(
      raw.sidePanelVisibleByProject,
      (entry): entry is boolean => typeof entry === 'boolean'
    ),
    botSettingsPageByProject: sanitizeBotSettingsPages(raw.botSettingsPageByProject),
    worktreePickByProject: sanitizeMap(raw.worktreePickByProject, isNonEmptyString),
    chatsHiddenByProject: sanitizeMap(raw.chatsHiddenByProject, isTrue)
  }
}
