import { motion, useReducedMotion } from 'framer-motion'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight } from '@/components/icons'
import { CollapseExpandMotion } from '@/components/ui/collapse-expand-motion'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Spinner } from '@/components/ui/spinner'
import type { FilePathResolutionContext } from '@/lib/file-path-links'
import { cn } from '@/lib/utils'
import { useToolCallReveal } from '@/stores/tool-call-reveal-store'
import { CHAT_ROW_MIN_H } from './chat-layout'
import { CHEVRON_TRANSITION } from './chat-motion'
import type { TimelineItem } from './chat-timeline'
import { formatTurnDuration } from './format-turn-duration'
import { SubagentGroup } from './SubagentGroup'
import { useSubagentSurface } from './subagent-surface-context'
import { ThinkingStatus } from './ThinkingStatus'
import { layoutTurnSteps, TurnSteps, useTurnStepWindow } from './TurnSteps'
import { isToolCallRunning, type ParentTurn } from './tool-call-summary'
import { describeActiveTurn, earliestTurnTimestamp } from './turn-activity-live'
import type { EnterTracker } from './use-enter-tracker'

/**
 * How long the live "Calling …" text survives a gap between tool calls. Tool
 * switches arrive as two store flushes (old call settles, new call starts); a
 * short hold keeps the inline text mounted instead of flashing off and on.
 */
export const LIVE_DETAIL_HOLD_MS = 500

/**
 * Hold a live tool detail across short gaps between calls, while status lines
 * (compaction/retry/status) clear immediately. Returns null when inactive or
 * when the hold has elapsed without a new running call.
 */
function useHeldToolDetail(runningDetail: string | null, active: boolean): string | null {
  const [held, setHeld] = useState<string | null>(runningDetail)
  const heldRef = useRef<string | null>(runningDetail)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!active) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      heldRef.current = null
      setHeld(null)
      return
    }
    if (runningDetail !== null) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      heldRef.current = runningDetail
      setHeld(runningDetail)
      return
    }
    if (heldRef.current !== null && timerRef.current === null) {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        heldRef.current = null
        setHeld(null)
      }, LIVE_DETAIL_HOLD_MS)
    }
  }, [active, runningDetail])

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    },
    []
  )

  if (!active) return null
  return runningDetail ?? held
}

interface TurnActivityProps {
  items: TimelineItem[]
  active: boolean
  /** Where this turn stands; the subagents inside show running from it. */
  parentTurn: ParentTurn
  durationMs: number | null
  attentionRequired: boolean
  hasFinalResponse: boolean
  enter: EnterTracker
  /** Timestamp (ms) when the turn started; drives the live elapsed clock. */
  startedAt?: number | null
  /** Live OpenCode compaction or retry line. Shown only while the turn is active. */
  statusLine?: string | null
  /** Filesystem roots used for "Open file" actions on file tool calls. */
  filePathContext?: FilePathResolutionContext
}

/** Borderless, turn-level disclosure for reasoning, tools, and intermediate narration. */
function TurnActivityComponent({
  items,
  active,
  parentTurn,
  durationMs,
  attentionRequired,
  hasFinalResponse,
  enter,
  startedAt,
  statusLine,
  filePathContext
}: TurnActivityProps): React.JSX.Element {
  const reduced = useReducedMotion() ?? false
  const [open, setOpen] = useState(active || (!attentionRequired && !hasFinalResponse))
  const wasActive = useRef(active)
  // A manual fold during a live turn is the reader's choice for the rest of
  // that turn. Auto-open effects (new output, the trailing reply starting,
  // attention flags changing) must never yank the disclosure back open.
  const userCollapsedRef = useRef(false)
  const [fallbackStartedAt] = useState(() => Date.now())
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])

  useEffect(() => {
    if (active) {
      if (!userCollapsedRef.current) setOpen(true)
    } else if (wasActive.current && (hasFinalResponse || attentionRequired)) {
      userCollapsedRef.current = false
      setOpen(false)
    }
    wasActive.current = active
  }, [active, attentionRequired, hasFinalResponse])

  const handleOpenChange = (next: boolean): void => {
    if (!next && active) userCollapsedRef.current = true
    else if (next) userCollapsedRef.current = false
    setOpen(next)
  }

  const duration = formatTurnDuration(durationMs)
  const layout = useMemo(() => layoutTurnSteps(items), [items])
  const { subagentGroups } = layout
  // Subagents stay in the transcript when the turn folds: a closed turn
  // shows its subagent groups, in launch order, under its header. They move
  // there once the steps have folded away, so a group never shows twice.
  const pinnedGroups = useMemo(() => [...new Set(subagentGroups.values())], [subagentGroups])
  const [stepsFolded, setStepsFolded] = useState(!open)
  useEffect(() => {
    if (open) setStepsFolded(false)
  }, [open])
  const stepWindow = useTurnStepWindow(items[0]?.key ?? '')
  // A Background row in the status pill shows a card of this turn.
  const { sessionId } = useSubagentSurface()
  const revealNonce = useToolCallReveal(sessionId, (id) =>
    items.some((item) => item.kind === 'tool' && item.tool.toolCallId === id)
  )
  const stepCount = items.length
  const { reveal } = stepWindow
  // A new step must not reopen a turn the reader folded while a reveal is pending.
  const revealedNonce = useRef<number | null>(null)
  useEffect(() => {
    if (revealNonce === null || revealNonce === revealedNonce.current) return
    revealedNonce.current = revealNonce
    // Revealing a card is an explicit request, so it still opens a settled
    // turn — but a live turn the reader folded stays theirs to reopen.
    if (!(active && userCollapsedRef.current)) {
      userCollapsedRef.current = false
      setOpen(true)
    }
    reveal(stepCount)
  }, [revealNonce, stepCount, reveal, active])
  const turnStartedAt = startedAt ?? earliestTurnTimestamp(items) ?? fallbackStartedAt
  const liveDuration = active ? formatTurnDuration(Math.max(0, now - turnStartedAt)) : null
  // Keep the Level 1 header strictly fixed to status + duration; live tool
  // commands and compaction details render inside the Level 2 body below so
  // long commands can never crowd or push the elapsed timer out of view.
  const label = active ? 'Working…' : duration ? `Worked for ${duration}` : 'Worked'
  const trimmedStatusLine = active ? statusLine?.trim() || null : null
  // The live command/status text sits inline on the fixed-height summary row
  // (never as a separate row under the steps), so starting or settling a tool
  // cannot insert/unmount a row and shift the transcript below.
  const showLiveDetail = active && !hasFinalResponse
  const runningToolDetail = useMemo(() => {
    if (!showLiveDetail) return null
    const hasRunningTool = items.some(
      (item) => item.kind === 'tool' && isToolCallRunning(item.tool)
    )
    if (!hasRunningTool) return null
    return describeActiveTurn(items, null)
  }, [showLiveDetail, items])
  const heldToolDetail = useHeldToolDetail(runningToolDetail, showLiveDetail)
  const inlineDetail =
    items.length === 0
      ? (trimmedStatusLine ?? heldToolDetail)
      : showLiveDetail
        ? (trimmedStatusLine ?? heldToolDetail)
        : null

  const liveDetailNode = inlineDetail ? (
    <span
      data-testid="turn-active-detail"
      className="flex min-w-0 max-w-full flex-1 items-center gap-1.5 overflow-hidden pl-1 text-xs text-muted-foreground"
    >
      <Spinner size={12} decorative className="shrink-0 text-muted-foreground" />
      <span
        data-testid="turn-active-detail-text"
        title={inlineDetail}
        className="block min-w-0 max-w-full flex-1 fade-end"
      >
        {inlineDetail}
      </span>
    </span>
  ) : null

  if (items.length === 0) {
    return (
      <div className="my-1 w-full min-w-0 max-w-full overflow-hidden">
        <div
          data-testid="turn-activity-empty"
          className={cn(
            'flex w-full min-w-0 max-w-full items-center gap-1.5 overflow-hidden text-left text-xs text-muted-foreground',
            CHAT_ROW_MIN_H
          )}
        >
          <ThinkingStatus
            text={label}
            shimmer={active}
            className="shrink-0 font-medium tabular-nums"
          />
          {active && liveDuration ? (
            <span
              className="shrink-0 text-xs tabular-nums text-muted-foreground"
              data-testid="turn-live-duration"
            >
              {liveDuration}
            </span>
          ) : null}
          {liveDetailNode}
        </div>
      </div>
    )
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={handleOpenChange}
      className="my-1 w-full min-w-0 max-w-full overflow-hidden"
    >
      <CollapsibleTrigger
        className={cn(
          'flex w-full min-w-0 max-w-full cursor-pointer items-center gap-1.5 overflow-hidden text-left text-xs text-muted-foreground outline-none transition-colors duration-150 ease-out hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
          CHAT_ROW_MIN_H,
          attentionRequired && !active && 'text-destructive'
        )}
      >
        <motion.span
          aria-hidden="true"
          className="shrink-0"
          animate={{ rotate: open ? 90 : 0 }}
          transition={reduced ? { duration: 0 } : CHEVRON_TRANSITION}
        >
          <ChevronRight size={13} />
        </motion.span>
        <ThinkingStatus
          text={label}
          shimmer={active}
          className="shrink-0 font-medium tabular-nums"
        />
        {active && liveDuration ? (
          <span
            className="shrink-0 text-xs tabular-nums text-muted-foreground"
            data-testid="turn-live-duration"
          >
            {liveDuration}
          </span>
        ) : null}
        {attentionRequired && !active ? <span className="shrink-0">· needs attention</span> : null}
        {liveDetailNode}
      </CollapsibleTrigger>
      {!open && stepsFolded && pinnedGroups.length > 0 ? (
        <div data-turn-subagents className="w-full min-w-0 max-w-full overflow-hidden pl-4">
          {pinnedGroups.map((group) => (
            <SubagentGroup key={group.key} calls={group.calls} parentTurn={parentTurn} />
          ))}
        </div>
      ) : null}
      <CollapsibleContent forceMount className="w-full min-w-0 max-w-full overflow-hidden">
        <CollapseExpandMotion
          open={open}
          motion="chat"
          className="w-full min-w-0 max-w-full grid-cols-[minmax(0,1fr)]"
          onExitComplete={() => setStepsFolded(true)}
        >
          <div className="w-full min-w-0 max-w-full overflow-hidden pb-1 pl-4">
            <TurnSteps
              items={items}
              layout={layout}
              stepWindow={stepWindow}
              // Once the trailing reply is streaming outside this fold, the
              // activity steps are no longer the live tail: settle their label.
              active={active && !hasFinalResponse}
              parentTurn={parentTurn}
              enter={enter}
              filePathContext={filePathContext}
              softFailures={!active && hasFinalResponse && !attentionRequired}
            />
          </div>
        </CollapseExpandMotion>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * Memoized: a turn's activity row wraps every tool card + thought in that
 * turn — under a stream it is the largest subtree in the timeline. With
 * stabilized timeline items + a stable `enter` tracker, an unchanged turn
 * bails out of render entirely instead of re-walking hundreds of icons.
 */
export const TurnActivity = memo(TurnActivityComponent)
