import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { BotMemoryTopic } from '@/lib/bots-api'
import { cn } from '@/lib/utils'

export interface BotMemorySectionProps {
  memory: string
  topics: BotMemoryTopic[]
  topicName: string
  topicBody: string
  busy: boolean
  onMemoryChange: (next: string) => void
  onSaveMemory: () => void
  onOpenTopic: (name: string) => void
  onNewTopic: () => void
  onTopicNameChange: (next: string) => void
  onTopicBodyChange: (next: string) => void
  onSaveTopic: () => void
}

export function BotMemorySection({
  memory,
  topics,
  topicName,
  topicBody,
  busy,
  onMemoryChange,
  onSaveMemory,
  onOpenTopic,
  onNewTopic,
  onTopicNameChange,
  onTopicBodyChange,
  onSaveTopic
}: BotMemorySectionProps): React.JSX.Element {
  return (
    <SettingsSection id="memory">
      <SettingsGroup
        title="Memory"
        description="Trellis memory is always on: it keeps MEMORY.md and topic files in the bot folder."
      >
        <SettingsCard>
          <div className="space-y-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="bot-settings-memory-md" className="text-xs font-mono">
                MEMORY.md
              </Label>
              <Button type="button" size="xs" disabled={busy} onClick={onSaveMemory}>
                {busy ? 'Saving…' : 'Save'}
              </Button>
            </div>
            <Textarea
              id="bot-settings-memory-md"
              aria-label="MEMORY.md"
              value={memory}
              onChange={(event) => onMemoryChange(event.target.value)}
              rows={8}
              className="font-mono text-xs"
              disabled={busy}
            />
          </div>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Topic files"
        description="Longer notes stored under memory/<topic>.md."
        actions={
          <Button type="button" size="xs" variant="secondary" disabled={busy} onClick={onNewTopic}>
            New topic
          </Button>
        }
      >
        <SettingsCard>
          <div className="space-y-3 p-4">
            {topics.length === 0 ? (
              <p className="text-xs text-muted-foreground">No topic files yet.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {topics.map((topic) => (
                  <button
                    key={topic.name}
                    type="button"
                    onClick={() => onOpenTopic(topic.name)}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs transition-colors duration-150 ease-out hover:bg-foreground/[0.04]',
                      topicName === topic.name
                        ? 'bg-foreground/10 font-medium text-foreground'
                        : 'text-secondary-foreground'
                    )}
                  >
                    <span className="font-mono">{topic.name}</span>
                    <span className="tabular-nums text-muted-foreground">{topic.bytes} B</span>
                  </button>
                ))}
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="bot-settings-topic-name" className="text-xs">
                Topic name
              </Label>
              <Input
                id="bot-settings-topic-name"
                value={topicName}
                onChange={(event) => onTopicNameChange(event.target.value)}
                placeholder="decisions"
                className="h-9 font-mono text-xs"
                disabled={busy}
              />
              <Textarea
                aria-label="Topic file"
                value={topicBody}
                onChange={(event) => onTopicBodyChange(event.target.value)}
                rows={8}
                className="font-mono text-xs"
                disabled={busy}
              />
              <div className="flex justify-end">
                <Button type="button" size="xs" disabled={busy} onClick={onSaveTopic}>
                  Save topic
                </Button>
              </div>
            </div>
          </div>
        </SettingsCard>
      </SettingsGroup>
    </SettingsSection>
  )
}
