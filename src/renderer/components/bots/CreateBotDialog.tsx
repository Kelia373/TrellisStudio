/**
 * "New bot" dialog.
 *
 * Two ways in, one form: start from a built-in template (grouped by category
 * in `CreateBotTemplatePicker`) or start blank. Picking a template prefills
 * the editable name, avatar, permission tier and `SOUL.md`; the routing/model
 * binding keeps the dialog's existing default and is never pinned to a vendor.
 */

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatarPicker } from '@/components/bots/BotAvatarPicker'
import { BotRoutingPicker } from '@/components/bots/BotRoutingPicker'
import { CreateBotTemplatePicker } from '@/components/bots/CreateBotTemplatePicker'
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
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import { useBotTemplates } from '@/hooks/use-bot-templates'
import {
  type AccountAvailabilitySnapshot,
  defaultAccountKeyForAgent,
  engineBindingAvailability
} from '@/lib/account-availability'
import { defaultBotAvatar, encodeBotAvatar, randomAvatarSeed } from '@/lib/bot-avatar'
import { prewarmBotSilently } from '@/lib/bot-prewarm'
import { type BotTemplate, localizedTemplateText, templateAvatar } from '@/lib/bot-templates'
import {
  BOT_FILE_TARGETS,
  type BotView,
  type EngineBinding,
  PERMISSION_BIAS_LABEL,
  type PermissionBias,
  saveBot,
  writeBotFile
} from '@/lib/bots-api'
import { annotatePoolSlots, isAutoPoolId, isKnownCustomPool } from '@/lib/routing-model'
import { cn } from '@/lib/utils'
import { useAcpStore } from '@/stores/acp-store'
import { useAppLanguage } from '@/stores/app-settings-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { useQuotaStore } from '@/stores/quota-store'

export type CreateBotDialogMode = 'template' | 'blank'

export interface CreateBotDialogProps {
  open: boolean
  onClose: () => void
  /** Called with the newly created bot once saved (and optional SOUL.md written). */
  onCreated: (bot: BotView) => void
  /** Which creation flow opens first: template picker or blank bot. */
  initialMode?: CreateBotDialogMode
}

function initialAvatar(): string {
  return encodeBotAvatar(defaultBotAvatar(randomAvatarSeed()))
}

function bindingAvailability(
  binding: EngineBinding | null | undefined,
  snapshot: AccountAvailabilitySnapshot | null | undefined,
  agentConfigs: readonly { id: string; templateId?: string | null; command?: string | null }[],
  pools: readonly import('@/lib/model-pools-api').ModelPool[],
  cooldowns: Readonly<Record<string, import('@/lib/model-pools-api').ProviderCooldown>>
): ReturnType<typeof engineBindingAvailability> {
  const base = engineBindingAvailability(binding, snapshot, agentConfigs)
  const poolId = binding?.poolId?.trim()
  if (!binding || !poolId || isAutoPoolId(poolId)) return base
  if (!isKnownCustomPool(poolId, pools)) {
    return {
      available: false,
      reason: 'The selected routing pool no longer exists',
      account: null
    }
  }
  const pool = pools.find((item) => item.id === poolId)!
  const hasUsableSlot = annotatePoolSlots(pool, cooldowns, Date.now(), snapshot).some(
    (health) => health.available
  )
  return hasUsableSlot
    ? { available: true, reason: null, account: null }
    : {
        available: false,
        reason: 'The selected routing pool has no available slot',
        account: null
      }
}

function defaultEngineBinding(
  agentConfigs: readonly { id: string; templateId?: string | null; command?: string | null }[],
  snapshot: AccountAvailabilitySnapshot | null
): EngineBinding {
  // Pick the first agent whose account is actually usable; never seed the
  // first raw config when it is signed out / missing credentials.
  for (const config of agentConfigs) {
    const candidate: EngineBinding = {
      kind: 'acp',
      agentId: config.id,
      providerId: null,
      model: null,
      accountId: defaultAccountKeyForAgent(snapshot, config.templateId ?? config.id)
    }
    if (engineBindingAvailability(candidate, snapshot, agentConfigs).available) {
      return candidate
    }
  }
  return { kind: 'acp', agentId: null, providerId: null, model: null }
}

export function CreateBotDialog({
  open,
  onClose,
  onCreated,
  initialMode = 'template'
}: CreateBotDialogProps): React.JSX.Element {
  const agentConfigs = useAcpStore((state) => state.agentConfigs ?? [])
  const availability = useAccountAvailability()
  const snapshot = availability.loaded ? availability.snapshot : null
  const pools = useModelPoolsStore((state) => state.pools)
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const language = useAppLanguage()
  const [mode, setMode] = useState<CreateBotDialogMode>(initialMode)
  const {
    templates,
    loading: templatesLoading,
    failed: templatesFailed
  } = useBotTemplates(open && mode === 'template')
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState<string>(initialAvatar)
  const [engineBinding, setEngineBinding] = useState<EngineBinding>(() =>
    defaultEngineBinding(agentConfigs, snapshot)
  )
  const [bindingTouched, setBindingTouched] = useState(false)
  const [permissionBias, setPermissionBias] = useState<PermissionBias>('same-as-chat')
  const [soulContent, setSoulContent] = useState('')
  const [busy, setBusy] = useState(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset the form only when the dialog opens or its mode changes; later snapshot updates fill an empty binding in the effect below
  useEffect(() => {
    if (!open) return
    setMode(initialMode)
    setSelectedTemplateId(null)
    setName('')
    setAvatar(initialAvatar())
    setEngineBinding(defaultEngineBinding(useAcpStore.getState().agentConfigs ?? [], snapshot))
    setBindingTouched(false)
    setPermissionBias('same-as-chat')
    setSoulContent('')
    // Reset only when the dialog opens changes its mode; account resolution
    // later fills/replaces an untouched binding through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialMode])

  useEffect(() => {
    if (!open || !availability.loaded || bindingTouched) return
    const currentCheck = engineBindingAvailability(engineBinding, snapshot, agentConfigs)
    if (currentCheck.available) return
    const next = defaultEngineBinding(agentConfigs, snapshot)
    if (
      next.agentId === engineBinding.agentId &&
      (next.accountId ?? null) === (engineBinding.accountId ?? null)
    ) {
      return
    }
    setEngineBinding(next)
  }, [open, bindingTouched, engineBinding, availability.loaded, agentConfigs, snapshot])

  const selectedTemplate: BotTemplate | undefined =
    mode === 'template'
      ? templates.find((template) => template.id === selectedTemplateId)
      : undefined

  const handleSelectTemplate = (template: BotTemplate): void => {
    setSelectedTemplateId(template.id)
    setName(localizedTemplateText(template.name, language))
    setAvatar(templateAvatar(template))
    setPermissionBias(template.defaultPermissionBias)
    setSoulContent(template.soulMd)
  }

  const handleModeChange = (next: CreateBotDialogMode): void => {
    if (next === mode || busy) return
    setMode(next)
    setSelectedTemplateId(null)
    setName('')
    setAvatar(initialAvatar())
    setPermissionBias('same-as-chat')
    setSoulContent('')
  }

  const bindingCheck = bindingAvailability(engineBinding, snapshot, agentConfigs, pools, cooldowns)

  const handleCreate = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error('A bot needs a name')
      return
    }
    let availabilityNow = useQuotaStore.getState().availability
    if (!availabilityNow.loaded) {
      await useQuotaStore.getState().reloadAccountAvailability()
      availabilityNow = useQuotaStore.getState().availability
    }
    const currentCheck = bindingAvailability(
      engineBinding,
      availabilityNow.loaded ? availabilityNow.snapshot : snapshot,
      useAcpStore.getState().agentConfigs ?? agentConfigs,
      useModelPoolsStore.getState().pools,
      useModelPoolsStore.getState().cooldowns
    )
    if (!currentCheck.available) {
      toast.error('Choose an available route for this bot', {
        description: currentCheck.reason ?? undefined
      })
      return
    }
    setBusy(true)
    const outcome = await saveBot({
      name: trimmed,
      avatar,
      engineBinding,
      memoryMode: 'trellis',
      includeUserMd: true,
      mcpMode: 'inherit',
      mcpServerIds: [],
      skillMode: 'inherit',
      skillNames: [],
      permissionBias,
      enabled: true,
      extraArgs: [],
      templateId: selectedTemplate?.id ?? null,
      defaultWorkingDir: null
    })
    if (!outcome.ok || !outcome.data) {
      setBusy(false)
      toast.error('Could not save the bot', { description: outcome.message })
      return
    }
    const created = outcome.data
    // Warm the new bot's agent process in the background immediately; the
    // optional SOUL.md write and dialog close never wait for it. This is
    // process-only warm (released with the bot by removeBotWorkspace), never
    // an empty prepared session; prepared sessions stay owned by the launcher
    // / prepareChat warm pool.
    prewarmBotSilently(created, 'CreateBotDialog.prewarm')
    const trimmedSoul = soulContent.trim()
    // The host already wrote a template's SOUL.md on create; only overwrite
    // when the user edited it (or when a blank bot got a description).
    const templateSoul = selectedTemplate?.soulMd.trim() ?? ''
    const soulChanged = trimmedSoul.length > 0 && trimmedSoul !== templateSoul
    if (soulChanged) {
      const wrote = await writeBotFile(created.slug, BOT_FILE_TARGETS.soul, `${trimmedSoul}\n`)
      if (!wrote.ok) {
        toast.error('Could not save SOUL.md', { description: wrote.message })
      }
    }
    setBusy(false)
    toast.success(`Created ${created.name}`)
    onCreated(created)
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto overscroll-contain sm:max-w-[680px]"
        data-testid="create-bot-dialog"
      >
        <DialogHeader>
          <DialogTitle>New bot</DialogTitle>
          <DialogDescription>
            A bot keeps its own instructions, memory and skills.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div
            role="tablist"
            aria-label="Creation mode"
            className="grid grid-cols-2 gap-0.5 rounded-lg border border-border bg-muted/60 p-0.5"
          >
            {(
              [
                { id: 'template', label: 'From template' },
                { id: 'blank', label: 'Blank bot' }
              ] as const
            ).map((option) => {
              const active = mode === option.id
              return (
                <button
                  key={option.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={busy}
                  data-testid={`create-bot-mode-${option.id}`}
                  onClick={() => handleModeChange(option.id)}
                  className={cn(
                    'flex h-8 items-center justify-center rounded-md px-2 text-xs font-medium transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60',
                    FOCUS_RING_CLASS,
                    active
                      ? 'bg-card text-foreground shadow-2xs ring-1 ring-foreground/[0.08]'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          {mode === 'template' ? (
            <CreateBotTemplatePicker
              templates={templates}
              selectedId={selectedTemplateId}
              loading={templatesLoading}
              failed={templatesFailed}
              disabled={busy}
              onSelect={handleSelectTemplate}
            />
          ) : null}

          <div className="flex items-end gap-3">
            <BotAvatarPicker
              value={avatar}
              fallbackSeed={name.trim() || 'new-bot'}
              size="lg"
              disabled={busy}
              onChange={setAvatar}
            />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Label htmlFor="create-bot-name" className="text-xs">
                Name
              </Label>
              <Input
                id="create-bot-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="e.g. Release notes"
                className="h-9"
                disabled={busy}
                autoFocus={mode === 'blank'}
                data-testid="create-bot-name"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">路由策略</Label>
            <BotRoutingPicker
              value={engineBinding}
              disabled={busy}
              keepInactiveSelection={false}
              showPoolSummary={false}
              onChange={(next) => {
                setBindingTouched(true)
                setEngineBinding(next)
              }}
            />
            {!bindingCheck.available ? (
              <p
                data-testid="create-bot-binding-unavailable"
                className="text-xs leading-relaxed text-warning"
              >
                当前没有可用账号作为默认智能体：{bindingCheck.reason}
                。请先在账户设置中登录或启用账号。
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="create-bot-permission" className="text-xs">
              Permission
            </Label>
            <Select
              value={permissionBias}
              onValueChange={(next) => setPermissionBias(next as PermissionBias)}
              disabled={busy}
            >
              <SelectTrigger id="create-bot-permission" className="h-9">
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

          <div className="space-y-1.5">
            <Label htmlFor="create-bot-soul" className="text-xs">
              {selectedTemplate ? 'SOUL.md' : 'Who is it, and what does it do? (optional)'}
            </Label>
            <Textarea
              id="create-bot-soul"
              value={soulContent}
              onChange={(event) => setSoulContent(event.target.value)}
              placeholder={
                selectedTemplate
                  ? 'Edit the template instructions before creating.'
                  : 'Describe its role, tone and boundaries. Written to SOUL.md on create.'
              }
              rows={selectedTemplate ? 8 : 4}
              className={cn('text-sm', selectedTemplate && 'font-mono text-xs leading-relaxed')}
              disabled={busy}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            data-testid="create-bot-submit"
            onClick={() => void handleCreate()}
          >
            {busy ? 'Saving…' : 'Create bot'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
