/**
 * Bot workspace right-panel Home: the decoupled shell for a bot's Items +
 * Automations (the Orca "Items + Automations" home). The three sections —
 * Needs you, Closed, Automations — render their own empty state today; a
 * future items / automation engine feeds {@link BotHomePanelData} without
 * touching the layout.
 */

import { CircleCheck, ListChecks, Zap } from '@/components/icons'
import { SidePanelHeader } from '@/components/shell/SidePanelHeader'

export interface BotHomeItem {
  id: string
  title: string
  detail?: string
}

export interface BotHomeAutomation {
  id: string
  name: string
  schedule?: string
  detail?: string
}

/** What the Home panel renders. Empty until an items / automations engine is wired. */
export interface BotHomePanelData {
  needsYou: readonly BotHomeItem[]
  closed: readonly BotHomeItem[]
  automations: readonly BotHomeAutomation[]
}

export const EMPTY_BOT_HOME_DATA: BotHomePanelData = {
  needsYou: [],
  closed: [],
  automations: []
}

function HomeSection({
  id,
  title,
  icon,
  emptyTitle,
  emptyDetail,
  children
}: {
  id: string
  title: string
  icon: React.ReactNode
  emptyTitle?: string
  emptyDetail?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section
      data-testid={`bot-home-${id}`}
      aria-label={title}
      className="flex flex-col gap-2 rounded-lg border-[0.5px] border-border bg-card p-3"
    >
      <div className="flex items-center gap-1.5">
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {icon}
        </span>
        <h3 className="text-xs font-medium text-foreground">{title}</h3>
      </div>
      {children}
      {emptyTitle ? (
        <div className="flex flex-col gap-1 rounded-md border-[0.5px] border-dashed border-border px-3 py-3">
          <p className="text-xs font-medium text-secondary-foreground">{emptyTitle}</p>
          {emptyDetail ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{emptyDetail}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

/** Presentational Home panel: feed it data, get the three fixed sections. */
export function BotHomePanelView({
  data = EMPTY_BOT_HOME_DATA
}: {
  data?: BotHomePanelData
}): React.JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="bot-home-panel">
      <SidePanelHeader title="Home" />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <p className="px-1 text-xs leading-relaxed text-muted-foreground">
          Items and automations for this bot will live here. Nothing is connected yet, so every
          section is empty.
        </p>
        <HomeSection
          id="needs-you"
          title="Needs you"
          icon={<ListChecks size={13} aria-hidden />}
          emptyTitle={data.needsYou.length === 0 ? 'Nothing needs you right now.' : undefined}
          emptyDetail={
            data.needsYou.length === 0
              ? 'Items waiting on your decision will show up here.'
              : undefined
          }
        >
          {data.needsYou.map((item) => (
            <div key={item.id} className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">{item.title}</span>
              {item.detail ? (
                <span className="text-xs text-muted-foreground">{item.detail}</span>
              ) : null}
            </div>
          ))}
        </HomeSection>
        <HomeSection
          id="closed"
          title="Closed"
          icon={<CircleCheck size={13} aria-hidden />}
          emptyTitle={data.closed.length === 0 ? 'Nothing closed yet.' : undefined}
          emptyDetail={
            data.closed.length === 0 ? 'Completed items will be listed here.' : undefined
          }
        >
          {data.closed.map((item) => (
            <div key={item.id} className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">{item.title}</span>
              {item.detail ? (
                <span className="text-xs text-muted-foreground">{item.detail}</span>
              ) : null}
            </div>
          ))}
        </HomeSection>
        <HomeSection
          id="automations"
          title="Automations"
          icon={<Zap size={13} aria-hidden />}
          emptyTitle={data.automations.length === 0 ? 'No automations yet.' : undefined}
          emptyDetail={
            data.automations.length === 0
              ? 'Scheduled and event-driven runs for this bot will appear here.'
              : undefined
          }
        >
          {data.automations.map((automation) => (
            <div key={automation.id} className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-foreground">{automation.name}</span>
              {automation.schedule || automation.detail ? (
                <span className="text-xs text-muted-foreground">
                  {automation.schedule ?? automation.detail}
                </span>
              ) : null}
            </div>
          ))}
        </HomeSection>
      </div>
    </div>
  )
}

/** Bot workspace Home panel. Kept as a wrapper so a bot-keyed data source can plug in later. */
export function BotHomePanel({ botSlug }: { botSlug: string }): React.JSX.Element {
  // `botSlug` names the bot whose items/automations this panel will own.
  void botSlug
  return <BotHomePanelView />
}
