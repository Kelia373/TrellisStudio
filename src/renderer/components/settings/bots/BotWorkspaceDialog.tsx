import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatarPicker } from '@/components/bots/BotAvatarPicker'
import {
  Bot as BotIcon,
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  Home,
  Layers,
  MessageSquarePlus,
  Plug,
  Settings,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench
} from '@/components/icons'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { type ApiProviderView, listApiProviders } from '@/lib/api-providers'
import { defaultBotAvatar, encodeBotAvatar, randomAvatarSeed } from '@/lib/bot-avatar'
import { chatLabel, chatsOfBot } from '@/lib/bot-chats'
import {
  BOT_FILE_TARGETS,
  type BotMemoryTopic,
  type BotSkillEntry,
  type BotView,
  botSummary,
  deleteBot,
  type InjectionPreview,
  listBotMemoryTopics,
  listBotSkills,
  MEMORY_MODE_LABEL,
  type MemoryMode,
  PERMISSION_BIAS_LABEL,
  type PermissionBias,
  previewBot,
  readBotFile,
  readBotSkill,
  type SaveBotInput,
  saveBot,
  writeBotFile,
  writeBotSkill
} from '@/lib/bots-api'
import { formatRailRelativeTime } from '@/lib/relative-time'
import { confirm } from '@/lib/tauri-dialog'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'

/** A bot's four pages, and the settings surface behind the gear. */
export type BotPage = 'home' | 'connectors' | 'chats' | 'files' | 'settings'

/** The settings rows that open a panel of their own. */
type Section = 'agent' | 'permission' | 'workspace' | 'soul' | 'memory' | 'tools' | 'skills'

const SECTION_TITLE: Record<Section, string> = {
  agent: 'Agent',
  permission: 'Permission',
  workspace: 'Working directory',
  soul: 'Soul',
  memory: 'Memory',
  tools: 'Tools',
  skills: 'Skills'
}

/** The manifest the dialog edits, whether the bot exists yet or not. */
interface Draft {
  name: string
  avatar: string | null
  engineKind: 'acp' | 'opencode-api'
  agentId: string
  providerId: string
  model: string
  permissionBias: PermissionBias
  defaultWorkingDir: string
  extraArgs: string
  memoryMode: MemoryMode
  includeUserMd: boolean
  enabled: boolean
  mcpMode: 'inherit' | 'isolated'
  mcpServerIds: string[]
  skillMode: 'inherit' | 'isolated'
  skillNames: string[]
}

function draftOf(bot: BotView | null): Draft {
  return {
    name: bot?.name ?? '',
    avatar: bot ? (bot.avatar ?? null) : encodeBotAvatar(defaultBotAvatar(randomAvatarSeed())),
    engineKind: bot?.engineBinding.kind ?? 'acp',
    agentId: bot?.engineBinding.agentId ?? '',
    providerId: bot?.engineBinding.providerId ?? '',
    model: bot?.engineBinding.model ?? '',
    permissionBias: bot?.permissionBias ?? 'workspace-write',
    defaultWorkingDir: bot?.defaultWorkingDir ?? '',
    extraArgs: (bot?.extraArgs ?? []).join('\n'),
    memoryMode: bot?.memoryMode ?? 'trellis',
    includeUserMd: bot?.includeUserMd ?? true,
    enabled: bot?.enabled ?? true,
    mcpMode: bot?.mcpMode ?? 'inherit',
    mcpServerIds: bot?.mcpServerIds ?? [],
    skillMode: bot?.skillMode ?? 'inherit',
    skillNames: bot?.skillNames ?? []
  }
}

/** One flag per line; a line is one argument, never re-split. */
function flagsOf(draft: Draft): string[] {
  return draft.extraArgs
    .split('\n')
    .map((flag) => flag.trim())
    .filter(Boolean)
}

/** The request a draft saves: an absent slug creates a bot from the name. */
function manifestOf(draft: Draft, bot: BotView | null): SaveBotInput {
  return {
    slug: bot?.slug,
    name: draft.name.trim(),
    avatar: draft.avatar ?? bot?.avatar ?? null,
    engineBinding: {
      kind: draft.engineKind,
      agentId: draft.engineKind === 'acp' ? draft.agentId.trim() || null : null,
      providerId: draft.engineKind === 'opencode-api' ? draft.providerId.trim() || null : null,
      model: draft.engineKind === 'opencode-api' ? draft.model.trim() || null : null
    },
    memoryMode: draft.memoryMode,
    includeUserMd: draft.includeUserMd,
    mcpMode: draft.mcpMode,
    mcpServerIds: draft.mcpServerIds,
    skillMode: draft.skillMode,
    skillNames: draft.skillNames,
    permissionBias: draft.permissionBias,
    enabled: draft.enabled,
    extraArgs: flagsOf(draft),
    defaultWorkingDir: draft.defaultWorkingDir.trim() || null
  }
}

/** One memory file, or the count when there are several. */
function lineCount(count: number): string {
  if (count === 0) return '0 lines'
  return count === 1 ? '1 line' : `${count} lines`
}

/** A topic or skill name: what the host's file routes accept. */
const FILE_NAME_RE = /^[a-z0-9_-]+$/

/** The files behind a settings row: none, one, or a count. */
function fileCount(count: number): string {
  if (count === 0) return 'No files'
  return count === 1 ? '1 file' : `${count} files`
}

/** The MCP servers a bot may use: one takes the singular. */
function serverCount(count: number): string {
  return count === 1 ? '1 MCP server' : `${count} MCP servers`
}

/** The bot's engine, as the settings rows name it: the choice, not its id. */
function engineLabel(draft: Draft, agentName: string | null, providerName: string | null): string {
  if (draft.engineKind === 'opencode-api') return providerName ?? 'Custom API provider'
  return agentName ?? 'An ACP agent'
}

/**
 * One drill-down row: its icon, what the setting is, its current value, and the
 * chevron that opens the panel. A trailing control (a Switch) takes the
 * chevron's place and is a sibling of the button, never a control inside one.
 */
function DrillRow({
  id,
  icon,
  label,
  summary,
  trailing,
  onOpen
}: {
  id: string
  icon?: React.ReactNode
  label: string
  summary?: string
  trailing?: React.ReactNode
  onOpen: () => void
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        id={id}
        onClick={onOpen}
        className={cn(
          'flex min-w-0 flex-1 cursor-pointer items-center gap-3 px-4 py-3 text-left',
          'transition-colors duration-150 ease-out hover:bg-foreground/[0.04]',
          trailing ? 'pr-2' : 'pr-3'
        )}
      >
        {icon ? (
          <span aria-hidden="true" className="flex shrink-0 text-muted-foreground">
            {icon}
          </span>
        ) : null}
        <span className="min-w-0 flex-1 text-xs font-medium text-foreground">{label}</span>
        {summary ? (
          <span className="max-w-[60%] shrink-0 truncate text-xs text-muted-foreground">
            {summary}
          </span>
        ) : null}
        {trailing ? null : (
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        )}
      </button>
      {trailing ? <div className="shrink-0 pr-4">{trailing}</div> : null}
    </div>
  )
}

/**
 * One bot, as a page: what it is on `Home`, what it reaches on `Connectors`,
 * the chats it has on `Chats`, the files it owns on `Files` — and, behind the
 * gear, the drill-down list Orca shows: a row per choice with its current
 * value, and a panel behind each row.
 *
 * `bot: null` is the new-bot surface: the same dialog, opened on the manifest
 * that creates one.
 */
export function BotWorkspaceDialog({
  bot,
  open,
  initialPage = 'home',
  onClose,
  onSaved,
  onStartChat,
  onOpenChat,
  onOpenFolder
}: {
  bot: BotView | null
  open: boolean
  initialPage?: BotPage
  onClose: () => void
  /** The list changed: read it again. */
  onSaved: () => void
  /** Start a chat as this bot, as its main chat when `home`. */
  onStartChat: (home: boolean) => void
  /** Open one of the bot's chats in the workspace. */
  onOpenChat: (sessionId: string) => void
  onOpenFolder: (bot: BotView) => void
}): React.JSX.Element {
  const [page, setPage] = useState<BotPage>(initialPage)
  const [returnPage, setReturnPage] = useState<BotPage>('home')
  const [section, setSection] = useState<Section | null>(null)
  const [draft, setDraft] = useState<Draft>(() => draftOf(bot))
  const [soul, setSoul] = useState('')
  const [memory, setMemory] = useState('')
  const [userMd, setUserMd] = useState('')
  const [topics, setTopics] = useState<BotMemoryTopic[]>([])
  const [skills, setSkills] = useState<BotSkillEntry[]>([])
  /** The `memory/<topic>.md` open in the Memory panel, and its text. */
  const [topicName, setTopicName] = useState('')
  const [topicBody, setTopicBody] = useState('')
  /** The `skills/<name>/SKILL.md` open in the Skills panel, and its text. */
  const [skillName, setSkillName] = useState('')
  const [skillBody, setSkillBody] = useState('')
  /** The compiled instructions, once the soul panel asks for them. */
  const [preview, setPreview] = useState<InjectionPreview | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [providers, setProviders] = useState<ApiProviderView[]>([])
  const [busy, setBusy] = useState(false)
  const mcpServers = useAcpStore((state) => state.mcpServers)
  const sessionIndex = useAcpStore((state) => state.sessionIndex)
  const agentConfigs = useAcpStore((state) => state.agentConfigs)
  const slug = bot?.slug ?? ''
  const chats = chatsOfBot(sessionIndex, slug)
  const homeChat = chats.home
  const now = Date.now()
  const agentName = agentConfigs.find((config) => config.id === draft.agentId)?.name ?? null
  const providerName = providers.find((provider) => provider.id === draft.providerId)?.name ?? null
  const engineSummary = engineLabel(draft, agentName, providerName)

  const update = (patch: Partial<Draft>): void => setDraft((current) => ({ ...current, ...patch }))

  const loadFiles = useCallback(async (): Promise<void> => {
    if (!slug) {
      setSoul('')
      setMemory('')
      setUserMd('')
      setTopics([])
      setSkills([])
      return
    }
    const [soulFile, memoryFile, userFile, topicList, skillList] = await Promise.all([
      readBotFile(slug, BOT_FILE_TARGETS.soul),
      readBotFile(slug, BOT_FILE_TARGETS.memory),
      readBotFile(slug, BOT_FILE_TARGETS.user),
      listBotMemoryTopics(slug),
      listBotSkills(slug)
    ])
    setSoul(soulFile.data?.content ?? '')
    setMemory(memoryFile.data?.content ?? '')
    setUserMd(userFile.data?.content ?? '')
    setTopics(topicList.data ?? [])
    setSkills(skillList.data ?? [])
  }, [slug])

  // A custom-API bot needs a provider to exist before one can be picked.
  useEffect(() => {
    if (!open || draft.engineKind !== 'opencode-api') return
    let alive = true
    void listApiProviders().then((outcome) => {
      if (alive && outcome.ok) setProviders(outcome.data ?? [])
    })
    return () => {
      alive = false
    }
  }, [open, draft.engineKind])

  // The dialog opens on the page the row asked for; the files are re-read then,
  // and only then. A save may hand the dialog a fresh copy of the bot (the rail
  // re-reads its list), and that copy must not reset the page or the edits.
  const openedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!open) {
      openedFor.current = null
      return
    }
    const opening = `${bot?.slug ?? 'new'}:${initialPage}`
    if (openedFor.current === opening) return
    openedFor.current = opening
    setPage(initialPage)
    setReturnPage(initialPage === 'settings' ? 'home' : initialPage)
    setSection(null)
    setDraft(draftOf(bot))
    setTopicName('')
    setTopicBody('')
    setSkillName('')
    setSkillBody('')
    setPreview(null)
    setPreviewOpen(false)
    void loadFiles()
  }, [open, bot, initialPage, loadFiles])

  const saveManifest = async (patch: Partial<SaveBotInput> = {}): Promise<boolean> => {
    if (!draft.name.trim()) {
      toast.error('A bot needs a name')
      return false
    }
    setBusy(true)
    const outcome = await saveBot({ ...manifestOf(draft, bot), ...patch })
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the bot', { description: outcome.message })
      return false
    }
    toast.success(bot ? `Saved ${draft.name.trim()}` : `Created ${draft.name.trim()}`)
    onSaved()
    return true
  }

  const toggleEnabled = async (next: boolean): Promise<void> => {
    if (!bot) return
    update({ enabled: next })
    setBusy(true)
    const outcome = await saveBot({ ...manifestOf({ ...draft, enabled: next }, bot) })
    setBusy(false)
    if (!outcome.ok) {
      update({ enabled: !next })
      toast.error('Could not save the bot', { description: outcome.message })
      return
    }
    onSaved()
  }

  const updateAvatar = async (next: string): Promise<void> => {
    const previous = draft.avatar
    update({ avatar: next })
    if (!bot) return
    setBusy(true)
    const outcome = await saveBot({ ...manifestOf({ ...draft, avatar: next }, bot) })
    setBusy(false)
    if (!outcome.ok) {
      update({ avatar: previous })
      toast.error('Could not save the bot', { description: outcome.message })
      return
    }
    onSaved()
  }

  const remove = async (): Promise<void> => {
    if (!bot) return
    const confirmed = await confirm(
      'Delete this bot? Its SOUL.md, memory and skills are removed with it.',
      { title: 'Delete bot', kind: 'warning', okLabel: 'Delete', cancelLabel: 'Keep' }
    )
    if (!confirmed) return
    setBusy(true)
    const outcome = await deleteBot(bot.slug)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not delete the bot', { description: outcome.message })
      return
    }
    toast.success(`Deleted ${bot.name}`)
    onSaved()
    onClose()
  }

  const openTopic = async (name: string): Promise<void> => {
    setTopicName(name)
    setTopicBody('')
    if (!bot || !name) return
    const outcome = await readBotFile(bot.slug, `memory/${name}.md`)
    setTopicBody(outcome.data?.content ?? '')
  }

  const saveTopic = async (): Promise<void> => {
    if (!bot) return
    const name = topicName.trim()
    if (!FILE_NAME_RE.test(name)) {
      toast.error('Use lowercase letters, digits, dashes and underscores')
      return
    }
    setBusy(true)
    const outcome = await writeBotFile(bot.slug, `memory/${name}.md`, topicBody)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the page', { description: outcome.message })
      return
    }
    const refreshed = await listBotMemoryTopics(bot.slug)
    setTopics(refreshed.data ?? [])
    setTopicName(name)
    toast.success('Saved')
    onSaved()
  }

  const openSkill = async (name: string): Promise<void> => {
    setSkillName(name)
    setSkillBody('')
    if (!bot || !name) return
    const outcome = await readBotSkill(bot.slug, name)
    setSkillBody(outcome.ok ? (outcome.data?.content ?? '') : '')
  }

  const saveSkill = async (): Promise<void> => {
    if (!bot) return
    const name = skillName.trim()
    if (!FILE_NAME_RE.test(name)) {
      toast.error('Use lowercase letters, digits, dashes and underscores')
      return
    }
    setBusy(true)
    const outcome = await writeBotSkill(bot.slug, name, skillBody)
    setBusy(false)
    if (!outcome.ok) {
      toast.error('Could not save the skill', { description: outcome.message })
      return
    }
    const refreshed = await listBotSkills(bot.slug)
    setSkills(refreshed.data ?? [])
    setSkillName(name)
    toast.success('Saved')
    onSaved()
  }

  const togglePreview = async (): Promise<void> => {
    const next = !previewOpen
    setPreviewOpen(next)
    if (!next || !bot || preview) return
    const outcome = await previewBot(bot.slug)
    if (!outcome.ok) {
      toast.error('The preview could not be compiled', { description: outcome.message })
      return
    }
    setPreview(outcome.data ?? null)
  }

  const openFolder = (target: BotView | null): void => {
    if (target) onOpenFolder(target)
  }

  const openSettings = (): void => {
    setReturnPage(page === 'settings' ? returnPage : page)
    setPage('settings')
    setSection(null)
  }

  const title = bot?.name ?? 'New bot'
  const back = section
    ? { label: 'Settings', to: () => setSection(null) }
    : page === 'settings'
      ? { label: title, to: () => setPage(returnPage) }
      : { label: 'Bots', to: onClose }
  const crumb = section ? SECTION_TITLE[section] : page === 'settings' ? 'Settings' : title

  const tabs: { page: BotPage; label: string }[] = [
    { page: 'home', label: 'Home' },
    { page: 'connectors', label: 'Connectors' },
    { page: 'chats', label: 'Chats' },
    { page: 'files', label: 'Files' }
  ]

  const avatarCard = (
    <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-3">
      <BotAvatarPicker
        value={draft.avatar}
        fallbackSeed={bot?.slug || draft.name.trim() || 'bot'}
        size="lg"
        disabled={busy}
        onChange={(encoded) => void updateAvatar(encoded)}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold text-foreground">{title}</div>
        <div className="fade-end truncate text-xs text-muted-foreground">
          {bot ? botSummary(bot) : 'A bot keeps its own instructions, memory and skills.'}
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {bot ? bot.folderPath : 'The folder is created with the bot.'}
        </div>
      </div>
      <Button
        type="button"
        size="xs"
        variant="secondary"
        disabled={!bot}
        onClick={() => openFolder(bot)}
      >
        <FolderOpen size={12} /> Open folder
      </Button>
    </div>
  )

  const openMainChat = (): void => {
    if (homeChat) onOpenChat(homeChat.id)
    else onStartChat(true)
  }

  const homePage = (
    <div className="flex flex-col gap-3">
      <SettingsCard>
        <DrillRow
          id="bot-home-main-chat"
          icon={<Home size={14} />}
          label="Main chat"
          summary={homeChat ? formatRailRelativeTime(homeChat.lastActivityAt, now) : 'Not started'}
          onOpen={openMainChat}
        />
        <DrillRow
          id="bot-home-settings"
          icon={<Settings size={14} />}
          label="Bot settings"
          summary={engineSummary}
          onOpen={openSettings}
        />
      </SettingsCard>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Its SOUL.md is the only page that says how it works; its memory and skills are files in its
        own folder.
      </p>
    </div>
  )

  const connectorsPage = (
    <div className="flex flex-col gap-3">
      <SettingsCard>
        <div className="flex flex-col gap-1 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-foreground">Connectors</span>
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
              Not connected
            </span>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            A registry of connectors is coming. Until then nothing can be connected here, and a bot
            reaches other services only through the MCP servers under Tools.
          </p>
        </div>
      </SettingsCard>
    </div>
  )

  const chatsPage = (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <Button type="button" size="xs" variant="secondary" onClick={() => onStartChat(false)}>
          <MessageSquarePlus size={12} /> New chat
        </Button>
      </div>
      <SettingsCard>
        {homeChat ? (
          <DrillRow
            id="bot-chats-home"
            icon={<Home size={14} />}
            label="Main chat"
            summary={formatRailRelativeTime(homeChat.lastActivityAt, now)}
            onOpen={() => onOpenChat(homeChat.id)}
          />
        ) : (
          <button
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.04]"
            onClick={() => onStartChat(true)}
          >
            <span aria-hidden="true" className="flex shrink-0 text-muted-foreground">
              <Home size={14} />
            </span>
            <span className="min-w-0 flex-1 text-xs font-medium text-foreground">Main chat</span>
            <span className="shrink-0 text-xs text-muted-foreground">Not started</span>
            <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
          </button>
        )}
        {chats.chats.map((entry) => (
          <DrillRow
            key={entry.id}
            id={`bot-chat-${entry.id}`}
            label={chatLabel(entry)}
            summary={formatRailRelativeTime(entry.lastActivityAt, now)}
            onOpen={() => onOpenChat(entry.id)}
          />
        ))}
      </SettingsCard>
      {chats.home === null && chats.chats.length === 0 ? (
        <p className="text-xs text-muted-foreground">No chats yet.</p>
      ) : null}
    </div>
  )

  const fileRow = (name: string, meta: string, onOpen: () => void): React.JSX.Element => (
    <button
      key={name}
      type="button"
      className="flex min-w-0 items-center gap-3 px-4 py-3 text-left"
      onClick={onOpen}
    >
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{name}</span>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{meta}</span>
      <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-muted-foreground" />
    </button>
  )

  const filesPage = (
    <div className="flex flex-col gap-3">
      <SettingsCard>
        {fileRow('SOUL.md', `${bot?.soulBytes ?? 0} B`, () => {
          setPage('settings')
          setSection('soul')
        })}
        {fileRow('MEMORY.md', lineCount(bot?.memoryLines ?? 0), () => {
          setPage('settings')
          setSection('memory')
        })}
        {fileRow('USER.md', 'Shared', () => {
          setPage('settings')
          setSection('soul')
        })}
        {topics.map((topic) =>
          fileRow(`memory/${topic.name}.md`, `${topic.bytes} B`, () => {
            setPage('settings')
            setSection('memory')
            void openTopic(topic.name)
          })
        )}
        {skills.map((skill) =>
          fileRow(`skills/${skill.name}/SKILL.md`, `${skill.bytes} B`, () => {
            setPage('settings')
            setSection('skills')
            void openSkill(skill.name)
          })
        )}
      </SettingsCard>
      {bot ? (
        <p className="text-xs text-muted-foreground">
          Every file lives in the bot's folder; a skill is a folder with its own SKILL.md.
        </p>
      ) : null}
    </div>
  )

  const settingsList = (
    <div className="flex flex-col gap-4">
      <SettingsGroup title="Agent">
        <SettingsCard>
          <DrillRow
            id="bot-row-agent"
            icon={<BotIcon size={14} />}
            label="Agent"
            summary={engineSummary}
            onOpen={() => setSection('agent')}
          />
          <DrillRow
            id="bot-row-permission"
            icon={<ShieldCheck size={14} />}
            label="Permission"
            summary={PERMISSION_BIAS_LABEL[draft.permissionBias]}
            onOpen={() => setSection('permission')}
          />
          <DrillRow
            id="bot-row-workspace"
            icon={<Folder size={14} />}
            label="Working directory"
            summary={draft.defaultWorkingDir || 'The bot folder'}
            onOpen={() => setSection('workspace')}
          />
          <SettingsSwitchRow
            id="bot-enabled"
            label="Enabled"
            description="Offered in the Rail. A paused bot keeps its files."
            checked={draft.enabled}
            disabled={!bot || busy}
            onToggle={(next) => void toggleEnabled(next)}
          />
        </SettingsCard>
      </SettingsGroup>
      <SettingsGroup title="Soul and memory">
        <SettingsCard>
          <DrillRow
            id="bot-row-soul"
            icon={<Sparkles size={14} />}
            label="Soul"
            summary="SOUL.md, USER.md"
            onOpen={() => setSection('soul')}
          />
          <DrillRow
            id="bot-row-memory"
            icon={<Brain size={14} />}
            label="Memory"
            summary={fileCount(topics.length)}
            onOpen={() => setSection('memory')}
          />
        </SettingsCard>
      </SettingsGroup>
      <SettingsGroup title="Access">
        <SettingsCard>
          <DrillRow
            id="bot-row-connectors"
            icon={<Plug size={14} />}
            label="Connectors"
            summary="Not connected"
            onOpen={() => setPage('connectors')}
          />
          <DrillRow
            id="bot-row-tools"
            icon={<Wrench size={14} />}
            label="Tools"
            summary={
              draft.mcpMode === 'inherit' ? 'Inherited' : serverCount(draft.mcpServerIds.length)
            }
            onOpen={() => setSection('tools')}
          />
          <DrillRow
            id="bot-row-skills"
            icon={<Layers size={14} />}
            label="Skills"
            summary={fileCount(skills.length)}
            onOpen={() => setSection('skills')}
          />
        </SettingsCard>
      </SettingsGroup>
      {bot ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/40 px-4 py-3">
          <div className="min-w-0">
            <div className="text-xs font-medium text-foreground">Delete bot</div>
            <p className="text-xs text-muted-foreground">
              Its folder, SOUL.md, memory and skills are removed with it.
            </p>
          </div>
          <Button
            type="button"
            size="xs"
            variant="destructive"
            disabled={busy}
            onClick={() => void remove()}
          >
            <Trash2 size={12} /> Delete bot…
          </Button>
        </div>
      ) : null}
    </div>
  )

  const agentPanel = (
    <div className="flex flex-col gap-4">
      <div className="space-y-1.5">
        <Label htmlFor="bot-agent-name" className="text-xs">
          Name
        </Label>
        <Input
          id="bot-agent-name"
          value={draft.name}
          onChange={(event) => update({ name: event.target.value })}
          placeholder="e.g. Release notes"
          className="h-9"
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="bot-agent-engine" className="text-xs">
          Runs on
        </Label>
        <Select
          value={draft.engineKind}
          onValueChange={(value) => update({ engineKind: value as Draft['engineKind'] })}
        >
          <SelectTrigger id="bot-agent-engine" className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="acp">An ACP agent</SelectItem>
            <SelectItem value="opencode-api">Custom API provider</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {draft.engineKind === 'acp' ? (
        <div className="space-y-1.5">
          <Label htmlFor="bot-agent-id" className="text-xs">
            Agent
          </Label>
          <Select
            value={draft.agentId || undefined}
            onValueChange={(value) => update({ agentId: value })}
          >
            <SelectTrigger id="bot-agent-id" className="h-9">
              <SelectValue placeholder="Choose an agent" />
            </SelectTrigger>
            <SelectContent>
              {agentConfigs.map((config) => (
                <SelectItem key={config.id} value={config.id}>
                  {config.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {agentConfigs.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No agents are configured on this host. Add one in Settings, Agents.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="bot-agent-provider" className="text-xs">
              API provider
            </Label>
            <Select
              value={draft.providerId || undefined}
              onValueChange={(value) => update({ providerId: value })}
            >
              <SelectTrigger id="bot-agent-provider" className="h-9">
                <SelectValue placeholder="Choose a provider" />
              </SelectTrigger>
              <SelectContent>
                {providers.map((provider) => (
                  <SelectItem key={provider.id} value={provider.id}>
                    {provider.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {providers.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Add an API provider in Settings, then pick it here.
              </p>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-agent-model" className="text-xs">
              Model
            </Label>
            <Input
              id="bot-agent-model"
              value={draft.model}
              onChange={(event) => update({ model: event.target.value })}
              placeholder="Model (optional)"
              className="h-9 font-mono"
            />
          </div>
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="bot-agent-flags" className="text-xs">
          Launch flags
        </Label>
        <Textarea
          id="bot-agent-flags"
          value={draft.extraArgs}
          onChange={(event) => update({ extraArgs: event.target.value })}
          rows={3}
          className="font-mono text-xs"
          placeholder={'--fast\n--no-color'}
        />
        <p className="text-xs text-muted-foreground">
          One flag per line; the host passes each as its own argument.
        </p>
      </div>
    </div>
  )

  const permissionPanel = (
    <div className="space-y-1.5">
      <Label htmlFor="bot-permission-bias" className="text-xs">
        What it may do
      </Label>
      <Select
        value={draft.permissionBias}
        onValueChange={(value) => update({ permissionBias: value as PermissionBias })}
      >
        <SelectTrigger id="bot-permission-bias" className="h-9">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(PERMISSION_BIAS_LABEL) as PermissionBias[]).map((bias) => (
            <SelectItem key={bias} value={bias}>
              {PERMISSION_BIAS_LABEL[bias]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        The same limit every chat can ask for: reading only, writing in the workspace, or writing in
        a worktree.
      </p>
    </div>
  )

  const workspacePanel = (
    <div className="space-y-2">
      <Label htmlFor="bot-workspace-dir" className="text-xs">
        Default working directory
      </Label>
      <Input
        id="bot-workspace-dir"
        value={draft.defaultWorkingDir}
        onChange={(event) => update({ defaultWorkingDir: event.target.value })}
        placeholder="The bot's own folder when empty"
        className="h-9 font-mono"
      />
      <p className="text-xs text-muted-foreground">
        Where a chat as this bot starts. The bot's folder holds its notes and skills.
      </p>
    </div>
  )

  const soulPanel = (
    <div className="flex flex-col gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="bot-soul-md" className="text-xs">
          SOUL.md
        </Label>
        <Textarea
          id="bot-soul-md"
          value={soul}
          onChange={(event) => setSoul(event.target.value)}
          rows={12}
          className="font-mono text-xs"
          disabled={!bot}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="bot-user-md" className="text-xs">
          USER.md
        </Label>
        <Textarea
          id="bot-user-md"
          value={userMd}
          onChange={(event) => setUserMd(event.target.value)}
          rows={6}
          className="font-mono text-xs"
          disabled={!bot}
        />
        <p className="text-xs text-muted-foreground">
          The shared profile, included by every bot that asks for it.
        </p>
      </div>
      <div className="rounded-md border border-border">
        <button
          type="button"
          aria-expanded={previewOpen}
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04]"
          onClick={() => void togglePreview()}
        >
          Injection preview
          {previewOpen ? (
            <ChevronDown size={12} aria-hidden="true" className="text-muted-foreground" />
          ) : (
            <ChevronRight size={12} aria-hidden="true" className="text-muted-foreground" />
          )}
        </button>
        {previewOpen ? (
          <div className="space-y-2 border-t border-border p-3">
            {preview ? (
              <>
                <p className="text-xs text-muted-foreground">
                  {`${preview.bytes} B`} ·{' '}
                  {preview.sources
                    .filter((source) => source.included)
                    .map((source) => source.path)
                    .join(', ')}
                </p>
                <pre className="max-h-64 overflow-auto text-xs whitespace-pre-wrap">
                  {preview.instructions}
                </pre>
              </>
            ) : (
              <p className="text-xs text-muted-foreground">Compiling…</p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )

  const memoryPanel = (
    <div className="flex flex-col gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="bot-memory-mode" className="text-xs">
          Memory
        </Label>
        <Select
          value={draft.memoryMode}
          onValueChange={(value) => update({ memoryMode: value as MemoryMode })}
        >
          <SelectTrigger id="bot-memory-mode" className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(Object.keys(MEMORY_MODE_LABEL) as MemoryMode[]).map((mode) => (
              <SelectItem key={mode} value={mode}>
                {MEMORY_MODE_LABEL[mode]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-foreground">Include the shared profile</div>
          <div className="text-xs text-muted-foreground">
            USER.md applies to every bot that asks for it.
          </div>
        </div>
        <Switch
          aria-label="Include the shared profile"
          checked={draft.includeUserMd}
          onCheckedChange={(next) => update({ includeUserMd: next })}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="bot-memory-md" className="text-xs">
          MEMORY.md
        </Label>
        <Textarea
          id="bot-memory-md"
          value={memory}
          onChange={(event) => setMemory(event.target.value)}
          rows={10}
          className="font-mono text-xs"
          disabled={!bot}
        />
      </div>
      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">Topic files</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!bot}
            onClick={() => {
              setTopicName('')
              setTopicBody('')
            }}
          >
            New topic
          </Button>
        </div>
        {topics.length === 0 ? (
          <p className="text-xs text-muted-foreground">No topic files yet.</p>
        ) : (
          <div className="flex flex-wrap gap-1">
            {topics.map((topic) => (
              <button
                key={topic.name}
                type="button"
                className={cn(
                  'cursor-pointer rounded-md px-2 py-1 font-mono text-xs transition-colors duration-150 ease-out',
                  topicName === topic.name
                    ? 'bg-secondary text-foreground'
                    : 'text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground'
                )}
                onClick={() => void openTopic(topic.name)}
              >
                {topic.name}
              </button>
            ))}
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="bot-topic-name" className="text-xs">
            Topic name
          </Label>
          <Input
            id="bot-topic-name"
            value={topicName}
            onChange={(event) => setTopicName(event.target.value)}
            placeholder="decisions"
            className="h-8 font-mono text-xs"
            disabled={!bot}
          />
          <Textarea
            aria-label="Topic file"
            value={topicBody}
            onChange={(event) => setTopicBody(event.target.value)}
            rows={6}
            className="font-mono text-xs"
            disabled={!bot}
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              disabled={!bot || busy}
              onClick={() => void saveTopic()}
            >
              Save topic
            </Button>
          </div>
        </div>
      </div>
    </div>
  )

  const toolsPanel = (
    <div className="flex flex-col gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="bot-mcp-mode" className="text-xs">
          MCP servers
        </Label>
        <Select
          value={draft.mcpMode}
          onValueChange={(value) => update({ mcpMode: value as Draft['mcpMode'] })}
        >
          <SelectTrigger id="bot-mcp-mode" className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="inherit">Everything a chat gets</SelectItem>
            <SelectItem value="isolated">Only the ones I pick</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {draft.mcpMode === 'isolated' ? (
        <div className="max-h-56 space-y-1 overflow-auto rounded-md border border-border p-2">
          {mcpServers.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No MCP servers are configured on this host.
            </p>
          ) : (
            mcpServers.map((server) => {
              const id = server.id ?? server.name
              return (
                <label
                  key={id}
                  className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                >
                  <input
                    type="checkbox"
                    className="accent-primary"
                    checked={draft.mcpServerIds.includes(id)}
                    onChange={(event) =>
                      update({
                        mcpServerIds: event.target.checked
                          ? [...draft.mcpServerIds, id]
                          : draft.mcpServerIds.filter((kept) => kept !== id)
                      })
                    }
                  />
                  {server.name}
                </label>
              )
            })
          )}
        </div>
      ) : null}
    </div>
  )

  const skillsPanel = (
    <div className="flex flex-col gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="bot-skill-mode" className="text-xs">
          Skills
        </Label>
        <Select
          value={draft.skillMode}
          onValueChange={(value) => update({ skillMode: value as Draft['skillMode'] })}
        >
          <SelectTrigger id="bot-skill-mode" className="h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="inherit">Everything a chat gets</SelectItem>
            <SelectItem value="isolated">Only the ones I pick</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2 rounded-md border border-border p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">Skill files</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={!bot}
            onClick={() => {
              setSkillName('')
              setSkillBody('')
            }}
          >
            New skill
          </Button>
        </div>
        {skills.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            This bot has no skills yet. A skill is a folder under skills/ with its own SKILL.md.
          </p>
        ) : (
          <div className="space-y-1">
            {skills.map((skill) => (
              <div key={skill.name} className="flex items-center gap-2 text-xs text-foreground">
                <input
                  type="checkbox"
                  aria-label={`Use ${skill.name}`}
                  className="accent-primary"
                  checked={draft.skillNames.includes(skill.name)}
                  disabled={draft.skillMode !== 'isolated'}
                  onChange={(event) =>
                    update({
                      skillNames: event.target.checked
                        ? [...draft.skillNames, skill.name]
                        : draft.skillNames.filter((kept) => kept !== skill.name)
                    })
                  }
                />
                <button
                  type="button"
                  className={cn(
                    'min-w-0 flex-1 cursor-pointer truncate rounded px-1 py-0.5 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.04]',
                    skillName === skill.name && 'bg-secondary text-foreground'
                  )}
                  onClick={() => void openSkill(skill.name)}
                >
                  {skill.name}
                </button>
                <span className="shrink-0 truncate text-muted-foreground">{skill.description}</span>
              </div>
            ))}
          </div>
        )}
        <div className="space-y-1.5">
          <Label htmlFor="bot-skill-name" className="text-xs">
            Skill name
          </Label>
          <Input
            id="bot-skill-name"
            value={skillName}
            onChange={(event) => setSkillName(event.target.value)}
            placeholder="release-notes"
            className="h-8 font-mono text-xs"
            disabled={!bot}
          />
          <Textarea
            aria-label="SKILL.md"
            value={skillBody}
            onChange={(event) => setSkillBody(event.target.value)}
            rows={8}
            className="font-mono text-xs"
            disabled={!bot}
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              disabled={!bot || busy}
              onClick={() => void saveSkill()}
            >
              Save skill
            </Button>
          </div>
        </div>
      </div>
      <div className="flex justify-end">
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={!bot}
          onClick={() => openFolder(bot)}
        >
          <FolderOpen size={12} /> Open folder
        </Button>
      </div>
    </div>
  )

  const panelBody =
    section === 'agent'
      ? agentPanel
      : section === 'permission'
        ? permissionPanel
        : section === 'workspace'
          ? workspacePanel
          : section === 'soul'
            ? soulPanel
            : section === 'memory'
              ? memoryPanel
              : section === 'tools'
                ? toolsPanel
                : skillsPanel

  /** Saves the panel the user is looking at. */
  const saveSection = async (): Promise<void> => {
    if (section === 'soul') {
      if (!bot) return
      setBusy(true)
      const [soulOutcome, userOutcome] = await Promise.all([
        writeBotFile(bot.slug, BOT_FILE_TARGETS.soul, soul),
        writeBotFile(bot.slug, BOT_FILE_TARGETS.user, userMd)
      ])
      setBusy(false)
      if (!soulOutcome.ok || !userOutcome.ok) {
        toast.error('Could not save the page', {
          description: soulOutcome.message ?? userOutcome.message
        })
        return
      }
      toast.success('Saved')
      onSaved()
      setSection(null)
      return
    }
    if (section === 'memory' && bot) {
      setBusy(true)
      const written = await writeBotFile(bot.slug, BOT_FILE_TARGETS.memory, memory)
      setBusy(false)
      if (!written.ok) {
        toast.error('Could not save the page', { description: written.message })
        return
      }
    }
    const saved = await saveManifest()
    if (saved) setSection(null)
  }

  const sectionPanel = (
    <div className="flex flex-col gap-4">
      <div className="text-sm font-medium text-foreground">
        {section ? SECTION_TITLE[section] : ''}
      </div>
      {panelBody}
      <div className="flex justify-end gap-2 border-t border-border pt-3">
        <Button type="button" size="sm" variant="ghost" onClick={() => setSection(null)}>
          Back
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || (section !== 'agent' && !bot)}
          onClick={() => void saveSection()}
        >
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  )

  const body = !bot
    ? agentPanel
    : section !== null
      ? sectionPanel
      : page === 'settings'
        ? settingsList
        : page === 'home'
          ? homePage
          : page === 'connectors'
            ? connectorsPage
            : page === 'chats'
              ? chatsPage
              : filesPage

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col gap-3">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <button
            type="button"
            className="inline-flex min-w-0 items-center gap-1 rounded hover:text-foreground"
            onClick={back.to}
          >
            <ChevronLeft size={12} aria-hidden="true" />
            <span className="truncate">{back.label}</span>
          </button>
          <span aria-hidden="true">/</span>
          <span className="truncate text-foreground">{crumb}</span>
        </div>
        {avatarCard}
        {bot && section === null && page !== 'settings' ? (
          <div role="tablist" aria-label="Bot pages" className="flex items-center gap-1">
            {tabs.map((tab) => (
              <button
                key={tab.page}
                role="tab"
                type="button"
                aria-selected={page === tab.page}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs',
                  page === tab.page
                    ? 'bg-secondary font-medium text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                )}
                onClick={() => setPage(tab.page)}
              >
                {tab.label}
              </button>
            ))}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="ml-auto size-7 text-muted-foreground"
              aria-label="Bot settings"
              title="Bot settings"
              onClick={openSettings}
            >
              <Settings size={14} />
            </Button>
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">{body}</div>
        {!bot ? (
          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => {
                void saveManifest().then((saved) => {
                  // The tree re-reads the list; a created bot is opened from
                  // there rather than by keeping a stale `bot: null` page.
                  if (saved) onClose()
                })
              }}
            >
              {busy ? 'Saving…' : 'Create bot'}
            </Button>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
