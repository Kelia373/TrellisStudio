import { FolderOpen } from '@/components/icons'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsRow } from '@/components/settings/SettingsRow'
import { Button } from '@/components/ui/button'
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
import type { BotSkillEntry, McpMode, SkillMode } from '@/lib/bots-api'
import { cn } from '@/lib/utils'

export interface BotToolsSectionProps {
  mcpMode: McpMode
  mcpServerIds: string[]
  availableMcpServers: readonly { id?: string; name: string }[]
  skillMode: SkillMode
  skillNames: string[]
  skills: BotSkillEntry[]
  skillName: string
  skillBody: string
  busy: boolean
  onMcpModeChange: (next: McpMode) => void
  onMcpServerIdsChange: (next: string[]) => void
  onSkillModeChange: (next: SkillMode) => void
  onSkillNamesChange: (next: string[]) => void
  onOpenSkill: (name: string) => void
  onNewSkill: () => void
  onSkillNameChange: (next: string) => void
  onSkillBodyChange: (next: string) => void
  onSaveSkill: () => void
  onOpenFolder: () => void
}

export function BotToolsSection({
  mcpMode,
  mcpServerIds,
  availableMcpServers,
  skillMode,
  skillNames,
  skills,
  skillName,
  skillBody,
  busy,
  onMcpModeChange,
  onMcpServerIdsChange,
  onSkillModeChange,
  onSkillNamesChange,
  onOpenSkill,
  onNewSkill,
  onSkillNameChange,
  onSkillBodyChange,
  onSaveSkill,
  onOpenFolder
}: BotToolsSectionProps): React.JSX.Element {
  return (
    <SettingsSection id="tools">
      <SettingsGroup
        title="MCP servers"
        description="Choose whether this bot inherits every chat server or uses a picked subset."
      >
        <SettingsCard>
          <SettingsRow htmlFor="bot-settings-mcp-mode" label="MCP servers">
            <Select
              value={mcpMode}
              onValueChange={(next) => onMcpModeChange(next as McpMode)}
              disabled={busy}
            >
              <SelectTrigger id="bot-settings-mcp-mode" className="h-9 w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Everything a chat gets</SelectItem>
                <SelectItem value="isolated">Only the ones I pick</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          {mcpMode === 'isolated' ? (
            <div className="space-y-1.5 p-4">
              {availableMcpServers.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No MCP servers are configured on this host.
                </p>
              ) : (
                availableMcpServers.map((server) => {
                  const id = server.id ?? server.name
                  const checked = mcpServerIds.includes(id)
                  return (
                    <label
                      key={id}
                      className="flex cursor-pointer items-center gap-2 text-xs text-foreground"
                    >
                      <input
                        type="checkbox"
                        className="accent-primary"
                        checked={checked}
                        disabled={busy}
                        onChange={(event) =>
                          onMcpServerIdsChange(
                            event.target.checked
                              ? [...mcpServerIds, id]
                              : mcpServerIds.filter((kept) => kept !== id)
                          )
                        }
                      />
                      <span>{server.name}</span>
                    </label>
                  )
                })
              )}
            </div>
          ) : null}
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Skill files"
        description="Skills live under skills/<name>/SKILL.md in the bot folder."
        actions={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              disabled={busy}
              onClick={onNewSkill}
            >
              New skill
            </Button>
            <Button type="button" size="xs" variant="secondary" onClick={onOpenFolder}>
              <FolderOpen size={12} /> Open folder
            </Button>
          </div>
        }
      >
        <SettingsCard>
          <SettingsRow htmlFor="bot-settings-skill-mode" label="Skills">
            <Select
              value={skillMode}
              onValueChange={(next) => onSkillModeChange(next as SkillMode)}
              disabled={busy}
            >
              <SelectTrigger id="bot-settings-skill-mode" className="h-9 w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="inherit">Everything a chat gets</SelectItem>
                <SelectItem value="isolated">Only the ones I pick</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          <div className="space-y-3 p-4">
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
                      checked={skillNames.includes(skill.name)}
                      disabled={skillMode !== 'isolated' || busy}
                      onChange={(event) =>
                        onSkillNamesChange(
                          event.target.checked
                            ? [...skillNames, skill.name]
                            : skillNames.filter((kept) => kept !== skill.name)
                        )
                      }
                    />
                    <button
                      type="button"
                      className={cn(
                        'min-w-0 flex-1 cursor-pointer truncate rounded-md px-2 py-1 text-left font-mono transition-colors duration-150 ease-out hover:bg-foreground/[0.04]',
                        skillName === skill.name && 'bg-foreground/10 font-medium text-foreground'
                      )}
                      onClick={() => onOpenSkill(skill.name)}
                    >
                      {skill.name}
                    </button>
                    <span className="shrink-0 truncate text-muted-foreground">
                      {skill.description}
                    </span>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="bot-settings-skill-name" className="text-xs">
                Skill name
              </Label>
              <Input
                id="bot-settings-skill-name"
                value={skillName}
                onChange={(event) => onSkillNameChange(event.target.value)}
                placeholder="release-notes"
                className="h-9 font-mono text-xs"
                disabled={busy}
              />
              <Textarea
                aria-label="SKILL.md"
                value={skillBody}
                onChange={(event) => onSkillBodyChange(event.target.value)}
                rows={8}
                className="font-mono text-xs"
                disabled={busy}
              />
              <div className="flex justify-end">
                <Button type="button" size="xs" disabled={busy} onClick={onSaveSkill}>
                  Save skill
                </Button>
              </div>
            </div>
          </div>
        </SettingsCard>
      </SettingsGroup>
    </SettingsSection>
  )
}
