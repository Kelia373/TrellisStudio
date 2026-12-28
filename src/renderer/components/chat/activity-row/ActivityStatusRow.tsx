import { useReducedMotion } from 'framer-motion'
import { useId, useState } from 'react'
import {
  ArrowRightLeft,
  Bot,
  Brain,
  Check,
  ChevronRight,
  ListChecks,
  MessageQuestion,
  MessageSquare,
  RefreshCw,
  X,
  Zap
} from '@/components/icons'
import { CollapseExpandMotion } from '@/components/ui/collapse-expand-motion'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { cn } from '@/lib/utils'
import { CHAT_ROW_MIN_H } from '../chat-layout'
import type {
  ActivityKind,
  ActivityRowGlyph,
  ActivityRowModel,
  ActivityStatus
} from './activity-row.types'

/**
 * Theme-independent yellow ramp for live running / working indicators.
 * Pinned to Tailwind's yellow scale so switching color themes (Trellis,
 * Dracula, Catppuccin, Nord, Gruvbox, etc.) keeps one unmistakable yellow
 * signal while preserving contrast across light (≥3:1 UI) and dark modes.
 */
export const RUNNING_STATUS_COLOR_CLASS = 'text-yellow-600 dark:text-yellow-400'
/** Deeper light-mode yellow for 12px status text labels (≥4.5:1 WCAG AA). */
export const RUNNING_STATUS_TEXT_CLASS = 'text-yellow-700 dark:text-yellow-400'

const KIND_ICONS = {
  dispatch: MessageSquare,
  subagent: Bot,
  memory: Brain,
  item: ListChecks,
  automation: Zap
} as const satisfies Record<
  ActivityKind,
  React.ComponentType<{ size?: number | string; className?: string }>
>

const TASK_GLYPH_ICONS = {
  handoff: ArrowRightLeft,
  question: MessageQuestion,
  status: RefreshCw
} as const satisfies Record<
  ActivityRowGlyph,
  React.ComponentType<{ size?: number | string; className?: string }>
>

const STATUS_COLOR: Record<ActivityStatus, string> = {
  queued: 'text-muted-foreground',
  running: RUNNING_STATUS_COLOR_CLASS,
  done: 'text-success',
  needs_attention: 'text-warning',
  failed: 'text-destructive'
}

const STATUS_LABEL: Record<ActivityStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  needs_attention: 'Needs attention',
  failed: 'Failed'
}

export interface ActivityStatusMarkProps {
  status: ActivityStatus
  /** 8px for microdots, 12–14px for Rail/item-row/detail spinning indicators. */
  size?: 8 | 12 | 13 | 14
  className?: string
  /** Accessible name when this mark is the only status on screen. */
  label?: string
  /** Hide from the accessibility tree when nearby text already states it. */
  decorative?: boolean
}

function RunningSpinnerGlyph({ size }: { size: number }): React.JSX.Element {
  const reduced = useReducedMotion() ?? false
  const strokeWidth = size <= 8 ? 2.6 : 2.25
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      data-running-spinner=""
      data-motion-reduced={reduced ? 'true' : undefined}
      className="shrink-0 animate-spin [animation-duration:900ms] motion-reduce:animate-none"
      style={reduced ? { animationPlayState: 'paused' } : undefined}
    >
      <circle
        cx="8"
        cy="8"
        r="5.75"
        stroke="currentColor"
        strokeOpacity="0.24"
        strokeWidth={strokeWidth}
      />
      <path
        d="M 8 2.25 A 5.75 5.75 0 0 1 12.07 12.07"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      />
    </svg>
  )
}

/**
 * The shared semantic status mark: neutral gray queued dot, theme-independent
 * yellow spinning ring, green check, amber attention dot, destructive cross.
 * Used by activity rows, Bot items, and the Bots Rail working indicator so
 * live work carries one consistent visual signal across every surface.
 */
export function ActivityStatusMark({
  status,
  size = 8,
  className,
  label,
  decorative = true
}: ActivityStatusMarkProps): React.JSX.Element {
  const slotSizeClass = size >= 13 ? 'size-3.5' : size === 12 ? 'size-3' : 'size-2'
  const slotClass = cn(
    'inline-flex shrink-0 items-center justify-center',
    slotSizeClass,
    STATUS_COLOR[status],
    className
  )
  if (status === 'running') {
    const spinner = <RunningSpinnerGlyph size={size} />
    return decorative ? (
      <span aria-hidden="true" data-status-mark={status} className={slotClass}>
        {spinner}
      </span>
    ) : (
      <span
        role="status"
        aria-label={label ?? STATUS_LABEL[status]}
        title={label ?? STATUS_LABEL[status]}
        data-status-mark={status}
        className={slotClass}
      >
        {spinner}
      </span>
    )
  }

  const dotClass = size >= 12 ? 'size-2' : 'size-1.5'
  const glyph =
    status === 'done' ? (
      <Check size={size} strokeWidth={2.5} aria-hidden="true" />
    ) : status === 'failed' ? (
      <X size={size} strokeWidth={2.5} aria-hidden="true" />
    ) : status === 'needs_attention' ? (
      <span
        aria-hidden="true"
        className={cn('rounded-full bg-warning', size >= 12 ? dotClass : 'size-2')}
      />
    ) : (
      <span aria-hidden="true" className={cn('rounded-full bg-muted-foreground/60', dotClass)} />
    )

  return decorative ? (
    <span aria-hidden="true" data-status-mark={status} className={slotClass}>
      {glyph}
    </span>
  ) : (
    <span
      role="img"
      aria-label={label ?? STATUS_LABEL[status]}
      title={label ?? STATUS_LABEL[status]}
      data-status-mark={status}
      className={slotClass}
    >
      {glyph}
    </span>
  )
}

function hasDetail(model: ActivityRowModel): boolean {
  const detail = model.detail
  if (!detail) return false
  return Boolean(
    detail.taskType ||
      detail.body ||
      detail.error ||
      (detail.metaLines && detail.metaLines.length > 0)
  )
}

export interface ActivityStatusRowProps {
  model: ActivityRowModel
  className?: string
}

/**
 * The main canvas's only event-status row primitive: one compact 3-slot line
 * (kind glyph + semantic status microdot, text, right-side meta/action/arrow)
 * with an animated disclosure drawer for body, error and weak debug metadata.
 */
export function ActivityStatusRow({ model, className }: ActivityStatusRowProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const detailId = useId()
  const expandable = hasDetail(model)
  const Icon = model.glyph ? TASK_GLYPH_ICONS[model.glyph] : KIND_ICONS[model.kind]
  const action = model.action
  const detail = model.detail
  const metaLines = detail?.metaLines ?? []

  const toggle = (): void => {
    if (expandable) setOpen((value) => !value)
  }

  return (
    <div
      data-activity-row=""
      data-testid={`activity-row-${model.id}`}
      data-kind={model.kind}
      data-glyph={model.glyph}
      data-status={model.status}
      className={cn('group/activity relative w-full', className)}
    >
      <div className={cn('flex items-center gap-2 px-1 text-xs leading-4', CHAT_ROW_MIN_H)}>
        {expandable ? (
          <button
            type="button"
            onClick={toggle}
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            className={cn(
              'flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-hidden',
              FOCUS_RING_CLASS,
              CHAT_ROW_MIN_H
            )}
          >
            <RowLeading model={model} Icon={Icon} />
            <RowText model={model} />
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <RowLeading model={model} Icon={Icon} />
            <RowText model={model} />
          </div>
        )}
        {model.meta ? (
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{model.meta}</span>
        ) : null}
        {action ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              action.onClick()
            }}
            className={cn(
              'shrink-0 cursor-pointer rounded-md px-1.5 py-0.5 text-2xs font-medium text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
              FOCUS_RING_CLASS
            )}
          >
            {action.label}
          </button>
        ) : null}
        {expandable ? (
          <button
            type="button"
            onClick={toggle}
            aria-label={open ? '收起详情' : '展开详情'}
            aria-expanded={open}
            className={cn(
              'inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
              FOCUS_RING_CLASS
            )}
          >
            <ChevronRight
              size={12}
              aria-hidden="true"
              className={cn(
                'transition-transform duration-150 ease-out motion-reduce:transition-none',
                open && 'rotate-90'
              )}
            />
          </button>
        ) : null}
      </div>
      {expandable ? (
        <CollapseExpandMotion open={open} motion="chat">
          <div
            id={detailId}
            className="ml-4 flex flex-col gap-1.5 border-l border-border/50 px-2 pt-1.5 pb-2"
          >
            {detail?.taskType ? (
              <div
                data-testid="activity-row-task-type"
                data-task-type={detail.taskType.raw}
                className="flex flex-wrap items-center gap-1.5 text-2xs"
              >
                <span className="text-muted-foreground">任务类型</span>
                <span className="rounded-full border-[0.5px] border-border bg-background px-1.5 py-0.5 font-medium text-secondary-foreground">
                  {detail.taskType.label}
                </span>
                <span className="font-mono text-muted-foreground/80">{detail.taskType.raw}</span>
              </div>
            ) : null}
            {detail?.body ? (
              <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-secondary-foreground">
                {detail.body}
              </p>
            ) : null}
            {detail?.error ? (
              <p
                data-testid="activity-row-error"
                className="whitespace-pre-wrap break-words text-xs leading-relaxed text-destructive"
              >
                {detail.error}
              </p>
            ) : null}
            {metaLines.length > 0 ? (
              <div
                data-testid="activity-row-debug"
                className="flex flex-col gap-0.5 text-2xs text-muted-foreground/70"
              >
                {metaLines.map((line, index) => (
                  <span key={`${index}-${line}`} className="break-all font-mono">
                    {line}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </CollapseExpandMotion>
      ) : null}
    </div>
  )
}

function RowLeading({
  model,
  Icon
}: {
  model: ActivityRowModel
  Icon: React.ComponentType<{ size?: number | string; className?: string }>
}): React.JSX.Element {
  return (
    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
      <Icon size={16} className="text-muted-foreground" />
      <span className="absolute -right-1 -bottom-1 rounded-full bg-background p-px">
        <ActivityStatusMark status={model.status} size={8} />
      </span>
    </span>
  )
}

function RowText({ model }: { model: ActivityRowModel }): React.JSX.Element {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap text-xs leading-4">
      {model.verb ? <span className="shrink-0 text-muted-foreground">{model.verb}</span> : null}
      {model.subject ? (
        <span className="shrink-0 font-medium text-foreground">{model.subject}</span>
      ) : null}
      {model.summary ? (
        <span className="min-w-0 truncate text-muted-foreground">· {model.summary}</span>
      ) : null}
    </span>
  )
}
