/**
 * Streamlined "New bot" dialog.
 *
 * Keeps creation crisp and jargon-free: clickable DiceBear Thumbs avatar,
 * name, the shared chat model/agent picker (`BotModelPicker`), permission
 * level, and an optional freeform description written straight to `SOUL.md`
 * right after the bot directory is created.
 */

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BotAvatarPicker } from '@/components/bots/BotAvatarPicker'
import { BotRoutingPicker } from '@/components/bots/BotRoutingPicker'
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
import { Textarea } from '@/components/ui/textarea'
import { defaultBotAvatar, encodeBotAvatar, randomAvatarSeed } from '@/lib/bot-avatar'
import { prewarmBotSilently } from '@/lib/bot-prewarm'
import {
  BOT_FILE_TARGETS,
  type BotView,
  type EngineBinding,
  PERMISSION_BIAS_LABEL,
  type PermissionBias,
  saveBot,
  writeBotFile
} from '@/lib/bots-api'
import { useAcpStore } from '@/stores/acp-store'

export interface CreateBotDialogProps {
  open: boolean
  onClose: () => void
  /** Called with the newly created bot once saved (and optional SOUL.md written). */
  onCreated: (bot: BotView) => void
}

function initialAvatar(): string {
  return encodeBotAvatar(defaultBotAvatar(randomAvatarSeed()))
}

export function CreateBotDialog({
  open,
  onClose,
  onCreated
}: CreateBotDialogProps): React.JSX.Element {
  const defaultAgentId = useAcpStore((state) => state.agentConfigs[0]?.id ?? null)
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState<string>(initialAvatar)
  const [engineBinding, setEngineBinding] = useState<EngineBinding>({
    kind: 'acp',
    agentId: defaultAgentId,
    providerId: null,
    model: null
  })
  const [permissionBias, setPermissionBias] = useState<PermissionBias>('same-as-chat')
  const [soulIntro, setSoulIntro] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setName('')
    setAvatar(initialAvatar())
    setEngineBinding({
      kind: 'acp',
      agentId: useAcpStore.getState().agentConfigs[0]?.id ?? null,
      providerId: null,
      model: null
    })
    setPermissionBias('same-as-chat')
    setSoulIntro('')
  }, [open])

  const handleCreate = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error('A bot needs a name')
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
      defaultWorkingDir: null
    })
    if (!outcome.ok || !outcome.data) {
      setBusy(false)
      toast.error('Could not save the bot', { description: outcome.message })
      return
    }
    const created = outcome.data
    // Warm the new bot's agent in the background immediately; the optional
    // SOUL.md write and dialog close never wait for it.
    prewarmBotSilently(created, 'CreateBotDialog.prewarm')
    const trimmedSoul = soulIntro.trim()
    if (trimmedSoul) {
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
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>New bot</DialogTitle>
          <DialogDescription>
            A bot keeps its own instructions, memory and skills.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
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
                autoFocus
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
              onChange={setEngineBinding}
            />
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
              Who is it, and what does it do? (optional)
            </Label>
            <Textarea
              id="create-bot-soul"
              value={soulIntro}
              onChange={(event) => setSoulIntro(event.target.value)}
              placeholder="Describe its role, tone and boundaries. Written to SOUL.md on create."
              rows={4}
              className="text-sm"
              disabled={busy}
            />
          </div>
        </div>

        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => void handleCreate()}>
            {busy ? 'Saving…' : 'Create bot'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
