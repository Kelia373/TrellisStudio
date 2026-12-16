/**
 * Bot workspace right-panel Connectors view: reuses the Bot Settings
 * connectors view honestly (nothing is connected yet) and offers a jump to
 * Bot Settings where this bot's tools, MCP servers and connector settings are
 * managed.
 */

import { SidePanelHeader } from '@/components/shell/SidePanelHeader'
import { Button } from '@/components/ui/button'
import { BotConnectorsSection } from '@/pages/bot-settings/connectors-section'
import { useSettingsModalStore } from '@/stores/settings-modal-store'

export function BotConnectorsPanel({ botSlug }: { botSlug: string }): React.JSX.Element {
  const openBot = useSettingsModalStore((state) => state.openBot)
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="bot-connectors-panel">
      <SidePanelHeader title="Connectors" />
      <div className="@container/settings flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        <BotConnectorsSection />
        <div className="flex flex-col gap-2 rounded-lg border-[0.5px] border-border bg-card p-3">
          <p className="text-xs leading-relaxed text-muted-foreground">
            Tools, MCP servers and connector settings for this bot live in Bot settings.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => openBot(botSlug, 'tools')}
            >
              Manage tools and MCP
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => openBot(botSlug, 'connectors')}
            >
              Bot settings
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
