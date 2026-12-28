/**
 * Pure data contract for the main canvas's one event-status row primitive.
 *
 * Every event-shaped status card in the canvas (bot dispatch, subagent,
 * memory, item, automation) maps its own domain state into this model and
 * renders it through `<ActivityStatusRow />`. Business components never draw
 * their own row styles.
 */

/** Icon family shown in the left slot of the row. */
export type ActivityKind = 'dispatch' | 'subagent' | 'memory' | 'item' | 'automation'

/** The five status meanings the whole app shares for event rows. */
export type ActivityStatus = 'queued' | 'running' | 'done' | 'needs_attention' | 'failed'

export type ActivityRowKind = ActivityKind
export type ActivityRowStatus = ActivityStatus
/** Optional task-type glyph override for dispatch mail rows. */
export type ActivityRowGlyph = 'handoff' | 'question' | 'status'

export interface ActivityRowTaskType {
  /** Human label (e.g. 移交任务 / 询问 / 状态同步). */
  label: string
  /** Raw type token (handoff / question / status / reply / nack). */
  raw: string
}

export interface ActivityRowDetail {
  /** Plain body shown when the row expands. */
  body?: string
  /** Failure text shown when the row expands. */
  error?: string
  /** Weak debug metadata pinned at the bottom of the expanded drawer. */
  metaLines?: readonly string[]
  /** Task type badge shown at the top of the expanded drawer. */
  taskType?: ActivityRowTaskType
}

export interface ActivityRowAction {
  label: string
  onClick: () => void
}

export interface ActivityRowModel {
  id: string
  kind: ActivityKind
  status: ActivityStatus
  /** Action word, e.g. 已询问 / 已派发 / 已回复 / 已记住 / 已失败. */
  verb: string
  /** Target subject, e.g. 开发Bot. Rendered bold in the primary foreground. */
  subject: string
  /** One-line summary; the row truncates it and never exposes raw ids. */
  summary: string
  /** Optional lightweight meta, e.g. 12s. */
  meta?: string
  /** Optional task-type icon override (handoff / question / status). */
  glyph?: ActivityRowGlyph
  /** Content revealed by the disclosure drawer. */
  detail?: ActivityRowDetail
  /** At most one lightweight action, e.g. 查看对话. */
  action?: ActivityRowAction
}
