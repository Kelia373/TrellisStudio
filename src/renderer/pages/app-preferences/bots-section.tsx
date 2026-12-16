/**
 * Settings → Experimental → Bots: the personas an agent chat can run as.
 *
 * A bot is a folder of files, so this panel edits files and a small manifest,
 * not a form of its own invention: the name and where it runs, how it
 * remembers, what it may do, then `SOUL.md` (the only page that says how it
 * works), the memory index and the shared profile. "Preview" shows exactly what
 * a session would carry; no token estimate is invented.
 *
 * The whole panel is mounted only while `experimentalBot` is on, so its
 * absence is the off state.
 */

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatar } from '@/components/bots/BotAvatar'
import { Bot as BotIcon, Edit, Eye, Plus, Trash2 } from '@/components/icons'
import { SettingsEmptyState } from '@/components/settings/SettingsEmptyState'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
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
import { type ApiProviderView, listApiProviders, PROVIDER_KIND_LABEL } from '@/lib/api-providers'
import { pruneBotDerivedConfigs } from '@/lib/bot-derived-configs'
import {
  BOT_FILE_CONFLICT_CODE,
  BOT_FILE_TARGETS,
  type BotView,
  botSummary,
  deleteBot,
  type EngineKind,
  type InjectionPreview,
  listBots,
  MEMORY_MODE_LABEL,
  type MemoryMode,
  normalizePermissionBias,
  PERMISSION_BIAS_LABEL,
  type PermissionBias,
  previewBot,
  readBotFile,
  type SaveBotInput,
  saveBot,
  writeBotFile
} from '@/lib/bots-api'
import { confirm } from '@/lib/tauri-dialog'
import { useAcpStore } from '@/stores/acp-store'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'

/** The manifest fields the dialog edits; the rest keep their stored values. */
interface BotDraft {
  /** The bot's own skills, for the isolated selection. */
  skills: string[]
  extraArgs: string[]
  defaultWorkingDir: string
  mcpMode: 'inherit' | 'isolated'
  mcpServerIds: string[]
  skillMode: 'inherit' | 'isolated'
  skillNames: string[]
  slug?: string
  name: string
  avatar?: string | null
  engineKind: EngineKind
  agentId: string
  providerId: string
  model: string
  memoryMode: MemoryMode
  includeUserMd: boolean
  permissionBias: PermissionBias
  /** Whether the bot is offered in the Rail; absent means on. */
  enabled?: boolean
}

function draftOf(bot: BotView): BotDraft {
  return {
    skills: bot.skills,
    extraArgs: bot.extraArgs,
    defaultWorkingDir: bot.defaultWorkingDir ?? '',
    mcpMode: bot.mcpMode,
    mcpServerIds: bot.mcpServerIds,
    skillMode: bot.skillMode,
    skillNames: bot.skillNames,
    slug: bot.slug,
    name: bot.name,
    avatar: bot.avatar ?? null,
    engineKind: bot.engineBinding.kind,
    agentId: bot.engineBinding.agentId ?? '',
    providerId: bot.engineBinding.providerId ?? '',
    model: bot.engineBinding.model ?? '',
    memoryMode: bot.memoryMode,
    includeUserMd: bot.includeUserMd,
    permissionBias: normalizePermissionBias(bot.permissionBias),
    enabled: bot.enabled
  }
}

const EMPTY_DRAFT: BotDraft = {
  skills: [],
  extraArgs: [],
  defaultWorkingDir: '',
  mcpMode: 'inherit',
  mcpServerIds: [],
  skillMode: 'inherit',
  skillNames: [],
  name: '',
  engineKind: 'acp',
  agentId: '',
  providerId: '',
  model: '',
  memoryMode: 'trellis',
  includeUserMd: true,
  permissionBias: 'same-as-chat',
  enabled: true
}

/** The request a draft saves: an absent slug creates a bot from the name. */
export function draftToInput(draft: BotDraft): SaveBotInput {
  return {
    slug: draft.slug,
    name: draft.name.trim(),
    avatar: draft.avatar ?? null,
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
    enabled: draft.enabled ?? true,
    extraArgs: draft.extraArgs ?? [],
    defaultWorkingDir: draft.defaultWorkingDir ?? null
  }
}

type Editor =
  | { kind: 'manifest'; draft: BotDraft }
  | { kind: 'files'; bot: BotView }
  | { kind: 'profile' }
  | { kind: 'preview'; slug: string; name: string }

export function BotsSection(): React.JSX.Element {
  const [bots, setBots] = useState<BotView[]>([])
  const [loading, setLoading] = useState(true)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [busySlug, setBusySlug] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    const outcome = await listBots()
    setLoading(false)
    if (!outcome.ok) {
      toast.error('Could not read the bots', { description: outcome.message })
      return
    }
    setBots(outcome.data ?? [])
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const remove = async (bot: BotView): Promise<void> => {
    const confirmed = await confirm(
      `Delete ${bot.name}? Its SOUL.md, memory and skills are removed with it.`,
      { title: 'Delete bot', kind: 'warning', okLabel: 'Delete', cancelLabel: 'Keep' }
    )
    if (!confirmed) return
    setBusySlug(bot.slug)
    const outcome = await deleteBot(bot.slug)
    setBusySlug(null)
    if (!outcome.ok) {
      toast.error(`Could not delete ${bot.name}`, { description: outcome.message })
      return
    }
    pruneBotDerivedConfigs(bot.slug)
    useBotWorkspaceStore.getState().removeBotWorkspace(bot.slug)
    await refresh()
    toast.success(`Deleted ${bot.name}`)
  }

  const addButton = (
    <Button
      type="button"
      variant="secondary"
      size="xs"
      onClick={() => setEditor({ kind: 'manifest', draft: EMPTY_DRAFT })}
    >
      <Plus size={12} /> New bot
    </Button>
  )

  if (loading && bots.length === 0) return <div className="contents" />

  return (
    <div className="contents">
      {bots.length === 0 ? (
        <SettingsEmptyState
          icon={<BotIcon size={20} />}
          title="No bots yet"
          description="A bot keeps its own instructions, memory and skills, and runs on an agent you choose."
          action={addButton}
        />
      ) : (
        <SettingsGroup
          title={bots.length === 1 ? '1 bot' : `${bots.length} bots`}
          description="A chat can run as a bot. Its SOUL.md is the only page that says how it works."
          actions={addButton}
        >
          <SettingsCard>
            {bots.map((bot) => (
              <div key={bot.slug} className="flex items-center gap-3 py-3 pl-4 pr-2.5">
                <BotAvatar avatar={bot.avatar} seed={bot.slug} size="md" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium leading-4 text-foreground">
                    {bot.name}
                  </div>
                  <div className="fade-end mt-0.5 text-xs leading-4 text-muted-foreground">
                    {bot.enabled === false ? 'Paused' : botSummary(bot)}
                  </div>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => setEditor({ kind: 'preview', slug: bot.slug, name: bot.name })}
                  aria-label={`Preview ${bot.name}`}
                >
                  <Eye size={12} /> Preview
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => setEditor({ kind: 'files', bot })}
                  aria-label={`Edit ${bot.name} files`}
                >
                  Files
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="size-7 text-muted-foreground"
                  onClick={() => setEditor({ kind: 'manifest', draft: draftOf(bot) })}
                  aria-label={`Edit ${bot.name}`}
                  title="Name, engine, memory and permissions"
                >
                  <Edit size={14} />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="size-7 text-muted-foreground"
                  disabled={busySlug === bot.slug}
                  onClick={() => void remove(bot)}
                  aria-label={`Delete ${bot.name}`}
                  title="Delete"
                >
                  <Trash2 size={14} />
                </Button>
              </div>
            ))}
          </SettingsCard>
          <div className="flex justify-end pt-2">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setEditor({ kind: 'profile' })}
            >
              Edit the shared profile
            </Button>
          </div>
        </SettingsGroup>
      )}

      {editor?.kind === 'manifest' && (
        <ManifestDialog
          key={editor.draft.slug ?? 'new'}
          draft={editor.draft}
          onClose={() => setEditor(null)}
          onSaved={async () => {
            setEditor(null)
            await refresh()
          }}
        />
      )}
      {editor?.kind === 'files' && <FilesDialog bot={editor.bot} onClose={() => setEditor(null)} />}
      {editor?.kind === 'profile' && <ProfileDialog onClose={() => setEditor(null)} />}
      {editor?.kind === 'preview' && (
        <PreviewDialog slug={editor.slug} name={editor.name} onClose={() => setEditor(null)} />
      )}
    </div>
  )
}

/** The manifest dialog: a name, an engine, how it remembers, what it may do. */
function ManifestDialog({
  draft,
  onClose,
  onSaved
}: {
  draft: BotDraft
  onClose: () => void
  onSaved: () => Promise<void>
}): React.JSX.Element {
  const [form, setForm] = useState<BotDraft>(draft)
  const mcpServers = useAcpStore((state) => state.mcpServers)
  const [providers, setProviders] = useState<ApiProviderView[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (form.engineKind !== 'opencode-api') return
    let alive = true
    void listApiProviders().then((outcome) => {
      if (alive && outcome.ok) setProviders(outcome.data ?? [])
    })
    return () => {
      alive = false
    }
  }, [form.engineKind])

  const update = (patch: Partial<BotDraft>): void =>
    setForm((current) => ({ ...current, ...patch }))

  const submit = async (): Promise<void> => {
    if (!form.name.trim()) {
      toast.error('A bot needs a name')
      return
    }
    if (form.engineKind === 'opencode-api' && !form.providerId.trim()) {
      toast.error('Choose the API provider this bot runs on')
      return
    }
    setSaving(true)
    const outcome = await saveBot(draftToInput(form))
    setSaving(false)
    if (!outcome.ok) {
      toast.error('Could not save the bot', { description: outcome.message })
      return
    }
    if (outcome.data) pruneBotDerivedConfigs(outcome.data.slug)
    toast.success(draft.slug ? `Saved ${form.name}` : `Created ${form.name}`)
    await onSaved()
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{draft.slug ? 'Edit bot' : 'New bot'}</DialogTitle>
          <DialogDescription>
            The files are created with the bot; you write SOUL.md afterwards.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="bot-name" className="text-xs">
              Name
            </Label>
            <Input
              id="bot-name"
              value={form.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="e.g. Release notes"
              className="h-9"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-engine" className="text-xs">
              Runs on
            </Label>
            <Select
              value={form.engineKind}
              onValueChange={(value) => update({ engineKind: value as EngineKind })}
            >
              <SelectTrigger id="bot-engine" className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="acp">An ACP agent</SelectItem>
                <SelectItem value="opencode-api">Custom API provider</SelectItem>
              </SelectContent>
            </Select>
            {form.engineKind === 'acp' ? (
              <Input
                value={form.agentId}
                onChange={(event) => update({ agentId: event.target.value })}
                placeholder="Agent id, when the chat should reuse one"
                className="h-9 font-mono"
              />
            ) : (
              <div className="space-y-1.5">
                <Select
                  value={form.providerId || undefined}
                  onValueChange={(value) => update({ providerId: value })}
                >
                  <SelectTrigger id="bot-provider" className="h-9">
                    <SelectValue placeholder="Choose a provider" />
                  </SelectTrigger>
                  <SelectContent>
                    {providers.map((provider) => (
                      <SelectItem key={provider.id} value={provider.id}>
                        {provider.name} · {PROVIDER_KIND_LABEL[provider.kind]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {providers.length === 0 && (
                  <p className="text-xs text-muted-foreground">
                    Add a provider in Settings → Providers first.
                  </p>
                )}
                <Input
                  value={form.model}
                  onChange={(event) => update({ model: event.target.value })}
                  placeholder="Model (optional)"
                  className="h-9 font-mono"
                />
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-memory" className="text-xs">
              Memory
            </Label>
            <Select
              value={form.memoryMode}
              onValueChange={(value) => update({ memoryMode: value as MemoryMode })}
            >
              <SelectTrigger id="bot-memory" className="h-9">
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
            <div>
              <div className="text-xs font-medium text-foreground">Include the shared profile</div>
              <div className="text-xs text-muted-foreground">
                USER.md applies to every bot that asks for it.
              </div>
            </div>
            <Switch
              id="bot-include-user"
              checked={form.includeUserMd}
              onCheckedChange={(next) => update({ includeUserMd: next })}
            />
          </div>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-medium text-foreground">Offered in the Rail</div>
              <div className="text-xs text-muted-foreground">
                A paused bot keeps its files and stays in this list.
              </div>
            </div>
            <Switch
              id="bot-enabled"
              checked={form.enabled ?? true}
              onCheckedChange={(next) => update({ enabled: next })}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-mcp" className="text-xs">
              MCP servers
            </Label>
            <Select
              value={form.mcpMode}
              onValueChange={(value) => update({ mcpMode: value as BotDraft['mcpMode'] })}
            >
              <SelectTrigger id="bot-mcp" className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Everything a chat gets</SelectItem>
                <SelectItem value="isolated">Only the ones I pick</SelectItem>
              </SelectContent>
            </Select>
            {form.mcpMode === 'isolated' && (
              <div className="max-h-40 space-y-1 overflow-auto rounded-md border border-border p-2">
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
                          checked={form.mcpServerIds.includes(id)}
                          onChange={(event) =>
                            update({
                              mcpServerIds: event.target.checked
                                ? [...form.mcpServerIds, id]
                                : form.mcpServerIds.filter((kept) => kept !== id)
                            })
                          }
                        />
                        {server.name}
                      </label>
                    )
                  })
                )}
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-skills" className="text-xs">
              Skills
            </Label>
            <Select
              value={form.skillMode}
              onValueChange={(value) => update({ skillMode: value as BotDraft['skillMode'] })}
            >
              <SelectTrigger id="bot-skills" className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Everything a chat gets</SelectItem>
                <SelectItem value="isolated">Only the ones I pick</SelectItem>
              </SelectContent>
            </Select>
            {form.skillMode === 'isolated' && (
              <div className="space-y-1 rounded-md border border-border p-2">
                {form.skills.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    This bot has no skills yet. Add them under its skills folder.
                  </p>
                ) : (
                  form.skills.map((skill) => (
                    <label
                      key={skill}
                      className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                    >
                      <input
                        type="checkbox"
                        className="accent-primary"
                        checked={form.skillNames.includes(skill)}
                        onChange={(event) =>
                          update({
                            skillNames: event.target.checked
                              ? [...form.skillNames, skill]
                              : form.skillNames.filter((kept) => kept !== skill)
                          })
                        }
                      />
                      {skill}
                    </label>
                  ))
                )}
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-permissions" className="text-xs">
              What it may do
            </Label>
            <Select
              value={form.permissionBias}
              onValueChange={(value) => update({ permissionBias: value as PermissionBias })}
            >
              <SelectTrigger id="bot-permissions" className="h-9">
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
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** SOUL.md and MEMORY.md, side by side in one dialog. */
function FilesDialog({ bot, onClose }: { bot: BotView; onClose: () => void }): React.JSX.Element {
  const [soul, setSoul] = useState('')
  const [memory, setMemory] = useState('')
  const [soulRevision, setSoulRevision] = useState<string | undefined>(undefined)
  const [memoryRevision, setMemoryRevision] = useState<string | undefined>(undefined)
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    void Promise.all([
      readBotFile(bot.slug, BOT_FILE_TARGETS.soul),
      readBotFile(bot.slug, BOT_FILE_TARGETS.memory)
    ]).then(([soulFile, memoryFile]) => {
      if (!alive) return
      setSoul(soulFile.data?.content ?? '')
      setMemory(memoryFile.data?.content ?? '')
      setSoulRevision(soulFile.data?.revision)
      setMemoryRevision(memoryFile.data?.revision)
      setLoaded(true)
    })
    return () => {
      alive = false
    }
  }, [bot.slug])

  const save = async (): Promise<void> => {
    setSaving(true)
    const [soulOutcome, memoryOutcome] = await Promise.all([
      soulRevision
        ? writeBotFile(bot.slug, BOT_FILE_TARGETS.soul, soul, soulRevision)
        : writeBotFile(bot.slug, BOT_FILE_TARGETS.soul, soul),
      memoryRevision
        ? writeBotFile(bot.slug, BOT_FILE_TARGETS.memory, memory, memoryRevision)
        : writeBotFile(bot.slug, BOT_FILE_TARGETS.memory, memory)
    ])
    setSaving(false)
    if (!soulOutcome.ok || !memoryOutcome.ok) {
      const failure = soulOutcome.ok ? memoryOutcome : soulOutcome
      if (failure.code === BOT_FILE_CONFLICT_CODE) {
        toast.error('The file was updated on disk. Refresh it before saving again.')
      } else {
        toast.error('Could not save the bot files', {
          description: soulOutcome.message ?? memoryOutcome.message
        })
      }
      return
    }
    setSoulRevision(soulOutcome.data?.revision)
    setMemoryRevision(memoryOutcome.data?.revision)
    toast.success(`Saved ${bot.name}`)
    onClose()
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{bot.name}</DialogTitle>
          <DialogDescription>
            SOUL.md is the only page that says how the bot works. MEMORY.md is one dated fact per
            line; the bot can add and remove lines itself.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="bot-soul" className="text-xs">
              SOUL.md
            </Label>
            <Textarea
              id="bot-soul"
              value={soul}
              onChange={(event) => setSoul(event.target.value)}
              rows={18}
              disabled={!loaded}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="bot-memory-file" className="text-xs">
              MEMORY.md
            </Label>
            <Textarea
              id="bot-memory-file"
              value={memory}
              onChange={(event) => setMemory(event.target.value)}
              rows={18}
              disabled={!loaded}
              className="font-mono text-xs"
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void save()} disabled={saving || !loaded}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The shared USER.md. */
function ProfileDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const [content, setContent] = useState('')
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let alive = true
    void readBotFile('', BOT_FILE_TARGETS.user).then((outcome) => {
      if (!alive) return
      setContent(outcome.data?.content ?? '')
      setLoaded(true)
    })
    return () => {
      alive = false
    }
  }, [])

  const save = async (): Promise<void> => {
    setSaving(true)
    const outcome = await writeBotFile('', BOT_FILE_TARGETS.user, content)
    setSaving(false)
    if (!outcome.ok) {
      toast.error('Could not save the profile', { description: outcome.message })
      return
    }
    toast.success('Saved the shared profile')
    onClose()
  }

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Shared profile</DialogTitle>
          <DialogDescription>
            USER.md is included by every bot that asks for it: who you are and what you expect.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          aria-label="USER.md"
          value={content}
          onChange={(event) => setContent(event.target.value)}
          rows={14}
          disabled={!loaded}
          className="font-mono text-xs"
        />
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void save()} disabled={saving || !loaded}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** What a session bound to this bot would carry, exactly as compiled. */
function PreviewDialog({
  slug,
  name,
  onClose
}: {
  slug: string
  name: string
  onClose: () => void
}): React.JSX.Element {
  const [preview, setPreview] = useState<InjectionPreview | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void previewBot(slug).then((outcome) => {
      if (!alive) return
      if (outcome.ok && outcome.data) setPreview(outcome.data)
      else setError(outcome.message ?? 'The preview could not be compiled')
    })
    return () => {
      alive = false
    }
  }, [slug])

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{name} — what a chat carries</DialogTitle>
          <DialogDescription>
            SOUL.md, the shared profile when included, the memory notes inside their fence, and the
            skill index. No token estimate is made.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="text-xs text-destructive">{error}</p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {preview ? `${preview.bytes} bytes` : 'Compiling…'}
              {preview && preview.skills.length > 0
                ? ` · ${preview.skills.map((skill) => skill.name).join(', ')}`
                : ''}
            </p>
            <pre className="max-h-96 overflow-auto rounded-md border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap">
              {preview?.instructions ?? ''}
            </pre>
            <div className="text-xs text-muted-foreground">
              {(preview?.sources ?? [])
                .filter((source) => source.included)
                .map((source) => `${source.path} (${source.bytes}B)`)
                .join(' · ')}
            </div>
          </>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
