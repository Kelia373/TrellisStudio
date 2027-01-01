import { create } from 'zustand'
import type {
  BotMemoryTopic,
  BotSkillEntry,
  EngineBinding,
  InjectionPreview,
  McpMode,
  PermissionBias,
  SkillMode
} from '@/lib/bots-api'

/** Editable manifest fields of one Bot inside a settings form. */
export interface ManifestDraft {
  name: string
  avatar: string | null
  engineBinding: EngineBinding
  permissionBias: PermissionBias
  includeUserMd: boolean
  enabled: boolean
  mcpMode: McpMode
  mcpServerIds: string[]
  skillMode: SkillMode
  skillNames: string[]
  /**
   * The Bot's default project folder path (the single persisted
   * `BotMeta.defaultWorkingDir` field; null means no default). Chosen from
   * the registered projects, ordinary folders and Git projects alike.
   */
  defaultWorkingDir: string | null
}

export type BotSettingsFilesStatus = 'idle' | 'loading' | 'ready'

/**
 * The complete draft of one Bot Settings form. Every field is owned by the
 * store rather than a React component so switching workspaces keeps unsaved
 * work, and every async result can check which scope/bot it belongs to.
 */
export interface BotSettingsDraftScope {
  botSlug: string
  draft: ManifestDraft | null
  hasManifestChanges: boolean
  /** Incremented on every manifest edit, so a late save cannot clear newer edits. */
  manifestVersion: number
  soul: string
  memory: string
  userMd: string
  soulRevision: string | undefined
  userRevision: string | undefined
  memoryRevision: string | undefined
  topicRevision: string | undefined
  soulDirty: boolean
  userDirty: boolean
  memoryDirty: boolean
  topicDirty: boolean
  skillDirty: boolean
  topics: BotMemoryTopic[]
  topicName: string
  topicBody: string
  skills: BotSkillEntry[]
  skillName: string
  skillBody: string
  preview: InjectionPreview | null
  previewOpen: boolean
  busy: boolean
  deleteConfirmOpen: boolean
  filesStatus: BotSettingsFilesStatus
  /** Changes whenever the mounted scope is invalidated, so late reads are ignored. */
  epoch: number
}

export function emptyBotSettingsDraftScope(
  botSlug: string,
  draft: ManifestDraft | null,
  epoch = 0
): BotSettingsDraftScope {
  return {
    botSlug,
    draft,
    hasManifestChanges: false,
    manifestVersion: 0,
    soul: '',
    memory: '',
    userMd: '',
    soulRevision: undefined,
    userRevision: undefined,
    memoryRevision: undefined,
    topicRevision: undefined,
    soulDirty: false,
    userDirty: false,
    memoryDirty: false,
    topicDirty: false,
    skillDirty: false,
    topics: [],
    topicName: '',
    topicBody: '',
    skills: [],
    skillName: '',
    skillBody: '',
    preview: null,
    previewOpen: false,
    busy: false,
    deleteConfirmOpen: false,
    filesStatus: 'idle',
    epoch
  }
}

interface BotSettingsDraftState {
  scopes: Record<string, BotSettingsDraftScope>
  /**
   * Creates the scope when absent or when it belonged to another Bot. An
   * existing scope for the same Bot is kept so unsaved edits survive remounts.
   */
  initScope: (scopeKey: string, botSlug: string, draft: ManifestDraft | null) => void
  /** Replaces a scope with a fresh draft, invalidating any older async work. */
  resetScope: (scopeKey: string, botSlug: string, draft: ManifestDraft | null) => void
  patchScope: (
    scopeKey: string,
    updater: (scope: BotSettingsDraftScope) => BotSettingsDraftScope
  ) => void
  bumpEpoch: (scopeKey: string) => number
  /** Cleanup for an unmount/target change: keeps loaded values but ignores late async work. */
  invalidateScope: (scopeKey: string) => void
  dropScope: (scopeKey: string) => void
}

function nextEpoch(scopes: Record<string, BotSettingsDraftScope>, scopeKey: string): number {
  return (scopes[scopeKey]?.epoch ?? 0) + 1
}

export const useBotSettingsDraftStore = create<BotSettingsDraftState>((set, get) => ({
  scopes: {},

  initScope: (scopeKey, botSlug, draft) => {
    if (!scopeKey) return
    const current = get().scopes[scopeKey]
    if (current?.botSlug === botSlug) return
    set((state) => ({
      scopes: {
        ...state.scopes,
        [scopeKey]: emptyBotSettingsDraftScope(botSlug, draft, nextEpoch(state.scopes, scopeKey))
      }
    }))
  },

  resetScope: (scopeKey, botSlug, draft) => {
    if (!scopeKey) return
    set((state) => ({
      scopes: {
        ...state.scopes,
        [scopeKey]: emptyBotSettingsDraftScope(botSlug, draft, nextEpoch(state.scopes, scopeKey))
      }
    }))
  },

  patchScope: (scopeKey, updater) => {
    if (!scopeKey) return
    set((state) => {
      const current = state.scopes[scopeKey]
      if (!current) return state
      const next = updater(current)
      if (next === current) return state
      return { scopes: { ...state.scopes, [scopeKey]: next } }
    })
  },

  bumpEpoch: (scopeKey) => {
    let epoch = 0
    set((state) => {
      const current = state.scopes[scopeKey]
      if (!current) return state
      epoch = current.epoch + 1
      return {
        scopes: {
          ...state.scopes,
          [scopeKey]: { ...current, epoch }
        }
      }
    })
    return epoch
  },

  invalidateScope: (scopeKey) => {
    if (!scopeKey) return
    set((state) => {
      const current = state.scopes[scopeKey]
      // A loaded draft stays usable across unmounts (and its late preview/topic
      // result applies to THIS scope only). An in-flight file load is cancelled
      // and left idle so the next mount starts a fresh one.
      if (current?.filesStatus !== 'loading') return state
      return {
        scopes: {
          ...state.scopes,
          [scopeKey]: {
            ...current,
            epoch: current.epoch + 1,
            filesStatus: 'idle'
          }
        }
      }
    })
  },

  dropScope: (scopeKey) => {
    if (!scopeKey) return
    set((state) => {
      if (!(scopeKey in state.scopes)) return state
      const scopes = { ...state.scopes }
      delete scopes[scopeKey]
      return { scopes }
    })
  }
}))

/** Test-only: discard every cached draft between cases. */
export function resetBotSettingsDraftsForTests(): void {
  useBotSettingsDraftStore.setState({ scopes: {} })
}
