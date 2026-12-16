/**
 * Create/edit dialog for a collaborative group: name, description, member
 * bots and the project repos mounted into the group workspace.
 */

import { useEffect, useState } from 'react'
import { toast } from 'sonner'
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
import { PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import { Textarea } from '@/components/ui/textarea'
import { type BotGroup, createBotGroup, updateBotGroup } from '@/lib/bot-groups-api'
import { cn } from '@/lib/utils'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { useProjects } from '@/stores/project-store'

function toggle(set: Set<string>, value: string): Set<string> {
  const next = new Set(set)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  return next
}

export interface GroupFormDialogProps {
  open: boolean
  mode: 'create' | 'edit'
  group?: BotGroup
  onClose: () => void
  onSaved: (group: BotGroup) => void
}

export function GroupFormDialog({
  open,
  mode,
  group,
  onClose,
  onSaved
}: GroupFormDialogProps): React.JSX.Element {
  const bots = useBotWorkspaceStore((state) => state.bots)
  const projects = useProjects()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [memberSlugs, setMemberSlugs] = useState<Set<string>>(new Set())
  const [projectIds, setProjectIds] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setName(group?.name ?? '')
    setDescription(group?.description ?? '')
    setMemberSlugs(new Set(group?.members.map((member) => member.botSlug) ?? []))
    setProjectIds(new Set(group?.projectIds ?? []))
  }, [open, group])

  const handleSave = async (): Promise<void> => {
    const trimmed = name.trim()
    if (!trimmed) {
      toast.error('A group needs a name')
      return
    }
    setBusy(true)
    const input = {
      name: trimmed,
      description: description.trim(),
      botSlugs: [...memberSlugs],
      projectIds: [...projectIds]
    }
    const outcome =
      mode === 'edit' && group ? await updateBotGroup(group.id, input) : await createBotGroup(input)
    setBusy(false)
    if (!outcome.ok || !outcome.data) {
      toast.error(mode === 'edit' ? 'Could not update the group' : 'Could not create the group', {
        description: outcome.message
      })
      return
    }
    toast.success(mode === 'edit' ? `Updated ${outcome.data.name}` : `Created ${outcome.data.name}`)
    onSaved(outcome.data)
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{mode === 'edit' ? 'Group settings' : 'New bot group'}</DialogTitle>
          <DialogDescription>
            Members collaborate in one durable chat; only mentioned bots are woken.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="group-form-name" className="text-xs">
              Name
            </Label>
            <Input
              id="group-form-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Review crew"
              className={cn(PANEL_FIELD_CLASS, 'h-9 px-2.5')}
              disabled={busy}
              autoFocus
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="group-form-description" className="text-xs">
              Description (optional)
            </Label>
            <Textarea
              id="group-form-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="What this group works on together."
              rows={2}
              className={cn(PANEL_FIELD_CLASS, 'min-h-[64px] resize-y px-2.5 py-2')}
              disabled={busy}
            />
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Member bots</Label>
            {bots.length === 0 ? (
              <p className="text-2xs text-muted-foreground">No bots yet.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {bots.map((bot) => {
                  const selected = memberSlugs.has(bot.slug)
                  return (
                    <button
                      key={bot.slug}
                      type="button"
                      role="checkbox"
                      aria-checked={selected}
                      data-testid={`group-bot-option-${bot.slug}`}
                      disabled={busy}
                      onClick={() => setMemberSlugs((current) => toggle(current, bot.slug))}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs transition-colors',
                        selected
                          ? 'border-border bg-foreground/10 text-foreground'
                          : 'border-border text-muted-foreground hover:bg-foreground/[0.03]'
                      )}
                    >
                      <span>{bot.name}</span>
                      <span className="text-2xs text-muted-foreground">@{bot.slug}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs">Mounted project repos</Label>
            {projects.length === 0 ? (
              <p className="text-2xs text-muted-foreground">No projects yet.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {projects.map((project) => {
                  const selected = projectIds.has(project.id)
                  return (
                    <button
                      key={project.id}
                      type="button"
                      role="checkbox"
                      aria-checked={selected}
                      data-testid={`group-project-option-${project.id}`}
                      disabled={busy || !project.path}
                      onClick={() => setProjectIds((current) => toggle(current, project.id))}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-2xs transition-colors',
                        selected
                          ? 'border-border bg-foreground/10 text-foreground'
                          : 'border-border text-muted-foreground hover:bg-foreground/[0.03]',
                        !project.path && 'opacity-50'
                      )}
                    >
                      {project.name}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" size="sm" disabled={busy} onClick={() => void handleSave()}>
            {busy ? 'Saving…' : mode === 'edit' ? 'Save changes' : 'Create group'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
