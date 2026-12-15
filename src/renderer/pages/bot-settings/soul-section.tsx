import { ChevronDown, ChevronRight } from '@/components/icons'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { SettingsSwitchRow } from '@/components/settings/SettingsSwitchRow'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { InjectionPreview } from '@/lib/bots-api'

export interface BotSoulSectionProps {
  soul: string
  userMd: string
  includeUserMd: boolean
  preview: InjectionPreview | null
  previewOpen: boolean
  busy: boolean
  onSoulChange: (next: string) => void
  onUserMdChange: (next: string) => void
  onIncludeUserMdChange: (next: boolean) => void
  onSaveSoulFiles: () => void
  onTogglePreview: () => void
}

export function BotSoulSection({
  soul,
  userMd,
  includeUserMd,
  preview,
  previewOpen,
  busy,
  onSoulChange,
  onUserMdChange,
  onIncludeUserMdChange,
  onSaveSoulFiles,
  onTogglePreview
}: BotSoulSectionProps): React.JSX.Element {
  return (
    <SettingsSection id="soul">
      <SettingsGroup
        title="SOUL.md"
        description="Its SOUL.md is the only page that says how it works; its memory and skills are files in its own folder."
        actions={
          <Button type="button" size="xs" disabled={busy} onClick={onSaveSoulFiles}>
            {busy ? 'Saving…' : 'Save files'}
          </Button>
        }
      >
        <SettingsCard>
          <div className="space-y-2 p-4">
            <Label htmlFor="bot-settings-soul" className="text-xs font-mono">
              SOUL.md
            </Label>
            <Textarea
              id="bot-settings-soul"
              aria-label="SOUL.md"
              value={soul}
              onChange={(event) => onSoulChange(event.target.value)}
              rows={12}
              className="font-mono text-xs"
              disabled={busy}
            />
          </div>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Shared profile"
        description="The shared profile, included by every bot that asks for it."
      >
        <SettingsCard>
          <SettingsSwitchRow
            id="bot-settings-include-user"
            label="Include the shared profile"
            description="USER.md applies to every bot that asks for it."
            checked={includeUserMd}
            disabled={busy}
            onToggle={onIncludeUserMdChange}
          />
          <div className="space-y-2 p-4">
            <Label htmlFor="bot-settings-user-md" className="text-xs font-mono">
              USER.md
            </Label>
            <Textarea
              id="bot-settings-user-md"
              aria-label="USER.md"
              value={userMd}
              onChange={(event) => onUserMdChange(event.target.value)}
              rows={6}
              className="font-mono text-xs"
              disabled={busy}
            />
          </div>
        </SettingsCard>
      </SettingsGroup>

      <SettingsGroup
        title="Injection preview"
        description="What a session bound to this bot carries as standing instructions."
      >
        <SettingsCard>
          <button
            type="button"
            aria-expanded={previewOpen}
            className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left text-xs font-medium text-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.03]"
            onClick={onTogglePreview}
          >
            <span>Injection preview</span>
            {previewOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          {previewOpen ? (
            <div className="space-y-2 border-t border-border p-4">
              {preview ? (
                <>
                  <div className="text-xs tabular-nums text-muted-foreground">
                    {preview.bytes} B ·{' '}
                    {preview.sources
                      .filter((source) => source.included)
                      .map((source) => source.path)
                      .join(', ')}
                  </div>
                  <pre className="max-h-72 overflow-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre-wrap text-foreground">
                    {preview.instructions}
                  </pre>
                </>
              ) : (
                <p className="text-xs text-muted-foreground">Compiling…</p>
              )}
            </div>
          ) : null}
        </SettingsCard>
      </SettingsGroup>
    </SettingsSection>
  )
}
