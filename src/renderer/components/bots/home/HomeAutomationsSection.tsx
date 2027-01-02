/**
 * Restrained Automations & Run Health block for the Bot Home panel.
 * - When empty, collapses into a single-line quiet footer instead of two large
 *   empty cards stealing viewport space.
 * - Inline creation form opens on demand (+ 新建), eliminating the permanently
 *   exposed "New automation" input.
 * - Failed / needs_you runs stay prominently highlighted; routine successes stay
 *   collapsed behind a quiet toggle.
 */

import { useState } from 'react'
import { AlertTriangle, ChevronRight, Plus, Zap } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { CollapseExpandMotion } from '@/components/ui/collapse-expand-motion'
import { FOCUS_RING_CLASS, PANEL_FIELD_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { type BotHomeAutomation, type BotHomeAutomationRun, runStatusLabel } from './bot-home-types'

function RunHealthRow({ run }: { run: BotHomeAutomationRun }): React.JSX.Element {
  const attention = run.status === 'failed' || run.status === 'needs_you'
  return (
    <div
      data-testid={`bot-home-run-${run.id}`}
      data-status={run.status}
      data-attention={attention ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-0.5 px-3 py-2',
        attention && 'bg-destructive/[0.06] border-l-2 border-l-destructive'
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs font-medium text-foreground">{run.automationName}</span>
        <span
          className={cn(
            'shrink-0 text-2xs font-medium',
            attention ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {runStatusLabel(run.status)}
        </span>
      </div>
      {run.detail ? (
        <span className="text-2xs leading-relaxed text-muted-foreground">{run.detail}</span>
      ) : null}
    </div>
  )
}

export function HomeAutomationsSection({
  automations,
  automationRuns,
  readOnly = false,
  readOnlyReason,
  onToggleAutomation,
  onRunAutomation,
  onCreateAutomation
}: {
  automations: readonly BotHomeAutomation[]
  automationRuns: readonly BotHomeAutomationRun[]
  readOnly?: boolean
  readOnlyReason?: string
  onToggleAutomation?: (automation: BotHomeAutomation) => void
  onRunAutomation?: (automation: BotHomeAutomation) => void
  onCreateAutomation?: (name: string) => void
}): React.JSX.Element {
  const [createOpen, setCreateOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [routineOpen, setRoutineOpen] = useState(false)

  const highlightedRuns = automationRuns.filter(
    (run) => run.status !== 'succeeded' && run.status !== 'skipped'
  )
  const routineRuns = automationRuns.filter(
    (run) => run.status === 'succeeded' || run.status === 'skipped'
  )

  const submitCreate = (event: React.FormEvent): void => {
    event.preventDefault()
    const trimmed = newName.trim()
    if (!trimmed) return
    onCreateAutomation?.(trimmed)
    setNewName('')
    setCreateOpen(false)
  }

  return (
    <div className="flex flex-col divide-y-[0.5px] divide-border">
      <section
        data-testid="bot-home-automations"
        data-group="automations"
        aria-label="自动化"
        className="flex flex-col py-2.5"
      >
        <div className="flex items-center justify-between gap-2 px-3 pb-1.5">
          <h3 className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
            <Zap size={12} aria-hidden="true" className="shrink-0" />
            <span className="truncate">自动化</span>
            {automations.length > 0 ? (
              <span className="shrink-0 tabular-nums">{automations.length}</span>
            ) : null}
          </h3>
          {onCreateAutomation ? (
            <button
              type="button"
              data-testid="bot-home-new-automation-trigger"
              disabled={readOnly}
              title={readOnlyReason}
              onClick={() => setCreateOpen((open) => !open)}
              className={cn(
                'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50',
                FOCUS_RING_CLASS
              )}
            >
              <Plus size={11} aria-hidden="true" className="shrink-0" />
              <span>新建</span>
            </button>
          ) : null}
        </div>

        <div className="divide-y-[0.5px] divide-border/60">
          {automations.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-3 py-2 text-2xs text-muted-foreground">
              <span>暂无定时或事件自动化</span>
            </div>
          ) : (
            automations.map((automation) => (
              <div
                key={automation.id}
                data-testid={`bot-home-automation-${automation.id}`}
                className="flex items-center justify-between gap-2 px-3 py-2 transition-colors duration-150 ease-out hover:bg-foreground/[0.03]"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-xs font-medium text-foreground">
                    {automation.name}
                  </span>
                  {automation.schedule || automation.detail ? (
                    <span className="truncate text-2xs text-muted-foreground">
                      {automation.schedule ?? automation.detail}
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Switch
                    size="sm"
                    checked={Boolean(automation.enabled)}
                    disabled={readOnly}
                    title={readOnlyReason}
                    aria-label={`${automation.enabled ? '暂停' : '启用'} ${automation.name}`}
                    onCheckedChange={() => onToggleAutomation?.(automation)}
                  />
                  <Button
                    size="xs"
                    variant="secondary"
                    className="shrink-0 whitespace-nowrap"
                    disabled={readOnly}
                    title={readOnlyReason}
                    aria-label={`运行 ${automation.name}`}
                    onClick={() => onRunAutomation?.(automation)}
                  >
                    运行
                  </Button>
                </div>
              </div>
            ))
          )}

          <CollapseExpandMotion open={createOpen}>
            <form className="flex items-center gap-1.5 px-3 py-2" onSubmit={submitCreate}>
              <input
                aria-label="新建自动化名称"
                placeholder="输入自动化名称…"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setCreateOpen(false)
                }}
                className={cn(PANEL_FIELD_CLASS, 'h-7 min-w-0 flex-1 px-2.5')}
              />
              <Button
                size="xs"
                variant="default"
                type="submit"
                className="shrink-0 whitespace-nowrap"
                disabled={!newName.trim()}
              >
                创建
              </Button>
            </form>
          </CollapseExpandMotion>
        </div>
      </section>

      {automationRuns.length > 0 ? (
        <section
          data-testid="bot-home-automation-runs"
          data-group="automation-runs"
          aria-label="运行健康度"
          className="flex flex-col py-2.5"
        >
          <div className="flex items-center justify-between gap-2 px-3 pb-1.5">
            <h3 className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
              <AlertTriangle size={12} aria-hidden="true" className="shrink-0" />
              <span className="truncate">运行记录</span>
            </h3>
            {highlightedRuns.length > 0 ? (
              <span className="shrink-0 whitespace-nowrap text-2xs font-medium tabular-nums text-destructive">
                {highlightedRuns.length} 项异常
              </span>
            ) : null}
          </div>

          <div className="divide-y-[0.5px] divide-border/60">
            {highlightedRuns.map((run) => (
              <RunHealthRow key={run.id} run={run} />
            ))}
            {routineRuns.length > 0 ? (
              <div data-testid="bot-home-run-routine">
                <button
                  type="button"
                  aria-expanded={routineOpen}
                  onClick={() => setRoutineOpen((open) => !open)}
                  className={cn(
                    'flex w-full items-center justify-between px-3 py-2 text-2xs text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.03] hover:text-foreground',
                    FOCUS_RING_CLASS
                  )}
                >
                  <span>{routineRuns.length} 条常规成功记录</span>
                  <ChevronRight
                    size={12}
                    aria-hidden="true"
                    className={cn(
                      'transition-transform duration-150 ease-out motion-reduce:transition-none',
                      routineOpen && 'rotate-90'
                    )}
                  />
                </button>
                <CollapseExpandMotion open={routineOpen}>
                  <div className="divide-y-[0.5px] divide-border/60 border-t-[0.5px] border-border/60">
                    {routineRuns.map((run) => (
                      <RunHealthRow key={run.id} run={run} />
                    ))}
                  </div>
                </CollapseExpandMotion>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  )
}
