/**
 * Bot Settings → Memory subpage (U4 redesign):
 *
 * Clean two-tab experience (never stacked vertically):
 * 1. 记忆管理: clickable `MEMORY.md` file link + manual add memory + vertical
 *    card list with date/time stamps, hover Edit/Delete icons, and double-click
 *    inline editing.
 * 2. 历史记忆: date-grouped reverse-chronological changelog cards showing `+`
 *    (记住了), `−` (忘记了), and `✎` (修改了) with timestamps & actor.
 */

import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Brain,
  Edit,
  ExternalLink,
  FileText,
  History,
  Minus,
  Plus,
  Trash2
} from '@/components/icons'
import { SettingsSection } from '@/components/settings/SettingsLayout'
import { Button } from '@/components/ui/button'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Textarea } from '@/components/ui/textarea'
import { isTauriContext } from '@/lib/tauri-runtime'
import { cn } from '@/lib/utils'
import {
  addMemoryEntry,
  type BotMemoryChangelogEntry,
  type BotMemoryEntry,
  currentDateStamp,
  deleteMemoryEntry,
  listMemoryChangelog,
  listMemoryEntries,
  openMemoryFile,
  updateMemoryEntry
} from './bot-memory-adapter'

type MemoryTab = 'manage' | 'history'

export interface BotMemorySectionProps {
  botSlug: string
  busy?: boolean
  onChanged?: () => void
}

function formatEntryStamp(entry: Pick<BotMemoryEntry, 'date' | 'time'>): string {
  if (entry.date && entry.time) return `${entry.date} ${entry.time}`
  if (entry.date) return entry.date
  return '长期记忆'
}

function formatChangelogClock(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return ''
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function groupChangelogByDate(
  entries: readonly BotMemoryChangelogEntry[]
): readonly { date: string; items: BotMemoryChangelogEntry[] }[] {
  const sorted = [...entries].sort((left, right) => right.createdAt - left.createdAt)
  const buckets = new Map<string, BotMemoryChangelogEntry[]>()
  for (const item of sorted) {
    const key = item.date?.trim() || '未知日期'
    const bucket = buckets.get(key) ?? []
    bucket.push(item)
    buckets.set(key, bucket)
  }
  return [...buckets.entries()]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, items]) => ({ date, items }))
}

function ChangelogBadge({ op }: { op: BotMemoryChangelogEntry['op'] }): React.JSX.Element {
  if (op === 'add') {
    return (
      <span className="inline-flex items-center gap-1 rounded-sm border-[0.5px] border-success/30 bg-success/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-success">
        <Plus size={10} aria-hidden="true" />
        <span>记住了</span>
      </span>
    )
  }
  if (op === 'forget') {
    return (
      <span className="inline-flex items-center gap-1 rounded-sm border-[0.5px] border-destructive/30 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-destructive">
        <Minus size={10} aria-hidden="true" />
        <span>忘记了</span>
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-sm border-[0.5px] border-primary/30 bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary">
      <Edit size={10} aria-hidden="true" />
      <span>修改了</span>
    </span>
  )
}

export function BotMemorySection({
  botSlug,
  busy = false,
  onChanged
}: BotMemorySectionProps): React.JSX.Element {
  const [tab, setTab] = useState<MemoryTab>('manage')
  const [entries, setEntries] = useState<BotMemoryEntry[]>([])
  const [changelog, setChangelog] = useState<BotMemoryChangelogEntry[]>([])
  const [loadingEntries, setLoadingEntries] = useState(true)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [mutating, setMutating] = useState(false)

  // Add-entry inline form
  const [adding, setAdding] = useState(false)
  const [addDraft, setAddDraft] = useState('')
  const addInputRef = useRef<HTMLTextAreaElement | null>(null)

  // Inline card editing
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const editInputRef = useRef<HTMLTextAreaElement | null>(null)

  const slugRef = useRef(botSlug)
  slugRef.current = botSlug

  const loadEntries = useCallback(async (slug: string): Promise<void> => {
    setLoadingEntries(true)
    const outcome = await listMemoryEntries(slug)
    if (slugRef.current !== slug) return
    setLoadingEntries(false)
    if (!outcome.ok) {
      toast.error('无法读取记忆列表', { description: outcome.message })
      return
    }
    setEntries(outcome.data ?? [])
  }, [])

  const loadHistory = useCallback(async (slug: string): Promise<void> => {
    setLoadingHistory(true)
    const outcome = await listMemoryChangelog(slug)
    if (slugRef.current !== slug) return
    setLoadingHistory(false)
    if (!outcome.ok) {
      toast.error('无法读取历史记忆', { description: outcome.message })
      return
    }
    setChangelog(outcome.data ?? [])
  }, [])

  useEffect(() => {
    setAdding(false)
    setAddDraft('')
    setEditingId(null)
    setEditDraft('')
    void loadEntries(botSlug)
    void loadHistory(botSlug)
  }, [botSlug, loadEntries, loadHistory])

  useEffect(() => {
    if (adding) addInputRef.current?.focus()
  }, [adding])

  useEffect(() => {
    if (editingId) editInputRef.current?.focus()
  }, [editingId])

  const handleOpenFile = useCallback(async () => {
    if (!isTauriContext()) return
    const outcome = await openMemoryFile(botSlug)
    if (!outcome.ok) {
      toast.error('无法打开 MEMORY.md', { description: outcome.message })
    }
  }, [botSlug])

  const handleConfirmAdd = useCallback(async () => {
    const text = addDraft.trim()
    if (!text || mutating || busy) return
    setMutating(true)
    const outcome = await addMemoryEntry(botSlug, text)
    if (slugRef.current !== botSlug) return
    setMutating(false)
    if (!outcome.ok) {
      toast.error('无法添加记忆', { description: outcome.message })
      return
    }
    setAddDraft('')
    setAdding(false)
    toast.success('已添加记忆')
    await Promise.all([loadEntries(botSlug), loadHistory(botSlug)])
    onChanged?.()
  }, [addDraft, botSlug, busy, loadEntries, loadHistory, mutating, onChanged])

  const startEditing = useCallback(
    (entry: BotMemoryEntry) => {
      if (mutating || busy) return
      setAdding(false)
      setEditingId(entry.id)
      setEditDraft(entry.content)
    },
    [busy, mutating]
  )

  const handleConfirmEdit = useCallback(async () => {
    if (!editingId || mutating || busy) return
    const text = editDraft.trim()
    if (!text) return
    setMutating(true)
    const outcome = await updateMemoryEntry(botSlug, editingId, text)
    if (slugRef.current !== botSlug) return
    setMutating(false)
    if (!outcome.ok) {
      toast.error('无法保存记忆修改', { description: outcome.message })
      return
    }
    setEditingId(null)
    setEditDraft('')
    toast.success('已更新记忆')
    await Promise.all([loadEntries(botSlug), loadHistory(botSlug)])
    onChanged?.()
  }, [botSlug, busy, editDraft, editingId, loadEntries, loadHistory, mutating, onChanged])

  const handleDelete = useCallback(
    async (entry: BotMemoryEntry) => {
      if (mutating || busy) return
      setMutating(true)
      const outcome = await deleteMemoryEntry(botSlug, entry.id)
      if (slugRef.current !== botSlug) return
      setMutating(false)
      if (!outcome.ok) {
        toast.error('无法删除记忆', { description: outcome.message })
        return
      }
      if (editingId === entry.id) {
        setEditingId(null)
        setEditDraft('')
      }
      toast.success('已遗忘该条记忆')
      await Promise.all([loadEntries(botSlug), loadHistory(botSlug)])
      onChanged?.()
    },
    [botSlug, busy, editingId, loadEntries, loadHistory, mutating, onChanged]
  )

  const handleAddKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setAdding(false)
      setAddDraft('')
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleConfirmAdd()
    }
  }

  const handleEditKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setEditingId(null)
      setEditDraft('')
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void handleConfirmEdit()
    }
  }

  const groupedChangelog = useMemo(() => groupChangelogByDate(changelog), [changelog])
  const nowStamp = currentDateStamp()
  const controlsDisabled = busy || mutating

  return (
    <SettingsSection id="memory" className="gap-3.5">
      {/* Top two-tab switcher */}
      <div
        role="tablist"
        aria-label="记忆分区"
        data-testid="bot-memory-tabs"
        className="grid grid-cols-2 gap-0.5 rounded-lg bg-muted/65 p-0.5 shadow-[inset_0_0_0_0.5px_oklch(var(--border))]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'manage'}
          data-testid="bot-memory-tab-manage"
          onClick={() => setTab('manage')}
          className={cn(
            'inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors duration-150 ease-out',
            FOCUS_RING_CLASS,
            tab === 'manage'
              ? 'bg-card text-foreground shadow-control'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <span>记忆管理</span>
          {entries.length > 0 ? (
            <span className="text-2xs tabular-nums text-muted-foreground">{entries.length}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          data-testid="bot-memory-tab-history"
          onClick={() => {
            setTab('history')
            void loadHistory(botSlug)
          }}
          className={cn(
            'inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors duration-150 ease-out',
            FOCUS_RING_CLASS,
            tab === 'history'
              ? 'bg-card text-foreground shadow-control'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <span>历史记忆</span>
          {changelog.length > 0 ? (
            <span className="text-2xs tabular-nums text-muted-foreground">{changelog.length}</span>
          ) : null}
        </button>
      </div>

      {/* Tab 1: Memory Management */}
      {tab === 'manage' ? (
        <div data-testid="bot-memory-manage-panel" className="flex flex-col gap-2.5">
          {/* Header toolbar: MEMORY.md file link (desktop) or label (web) + Add memory */}
          <div className="flex items-center justify-between gap-2">
            {isTauriContext() ? (
              <button
                type="button"
                data-testid="bot-memory-open-file"
                onClick={() => void handleOpenFile()}
                className={cn(
                  'inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 font-mono text-xs font-medium text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.04] hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
                title="打开本地 MEMORY.md 文件"
              >
                <FileText size={13} aria-hidden="true" className="shrink-0 text-muted-foreground" />
                <span className="truncate">MEMORY.md</span>
                <ExternalLink
                  size={11}
                  aria-hidden="true"
                  className="shrink-0 text-muted-foreground/80"
                />
              </button>
            ) : (
              <div className="inline-flex min-w-0 items-center gap-1.5 px-1.5 py-1 font-mono text-xs font-medium text-secondary-foreground">
                <FileText size={13} aria-hidden="true" className="shrink-0 text-muted-foreground" />
                <span className="truncate">MEMORY.md</span>
              </div>
            )}

            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid="bot-memory-add-trigger"
              disabled={controlsDisabled}
              onClick={() => {
                setEditingId(null)
                setAdding((open) => !open)
              }}
              className="shrink-0 whitespace-nowrap"
            >
              <Plus size={12} aria-hidden="true" />
              添加记忆
            </Button>
          </div>

          {/* Inline quick-add card */}
          {adding ? (
            <div
              data-testid="bot-memory-add-form"
              className="flex flex-col gap-2 rounded-lg border-[0.5px] border-foreground/20 bg-card p-3 shadow-control"
            >
              <div className="flex items-center justify-between text-2xs text-muted-foreground">
                <span className="font-mono tabular-nums">
                  {nowStamp.date} {nowStamp.time}
                </span>
                <span>Ctrl/⌘ + Enter 保存</span>
              </div>
              <Textarea
                ref={addInputRef}
                aria-label="新增记忆内容"
                placeholder="输入希望此 Bot 长期记住的规则、偏好或事实…"
                value={addDraft}
                onChange={(event) => setAddDraft(event.target.value)}
                onKeyDown={handleAddKeyDown}
                rows={3}
                disabled={controlsDisabled}
                className="bg-background/60 text-xs leading-relaxed"
              />
              <div className="flex items-center justify-end gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={controlsDisabled}
                  onClick={() => {
                    setAdding(false)
                    setAddDraft('')
                  }}
                >
                  取消
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  data-testid="bot-memory-add-submit"
                  disabled={controlsDisabled || !addDraft.trim()}
                  onClick={() => void handleConfirmAdd()}
                >
                  保存
                </Button>
              </div>
            </div>
          ) : null}

          {/* Memory card list */}
          {loadingEntries ? (
            <p className="py-8 text-center text-xs text-muted-foreground">正在读取记忆…</p>
          ) : entries.length === 0 ? (
            <div
              data-testid="bot-memory-empty"
              className="flex flex-col items-center gap-2 rounded-lg border-[0.5px] border-dashed border-border px-4 py-8 text-center"
            >
              <Brain size={16} aria-hidden="true" className="text-muted-foreground/70" />
              <div className="flex flex-col gap-0.5">
                <p className="text-xs font-medium text-foreground">还没有长期记忆</p>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  点击右上角「添加记忆」手动记录，或在对话中由 Bot 自动沉淀。
                </p>
              </div>
            </div>
          ) : (
            <ul
              data-testid="bot-memory-card-list"
              aria-label="记忆列表"
              className="flex flex-col gap-2"
            >
              {entries.map((entry) => {
                const isEditing = editingId === entry.id
                const stamp = formatEntryStamp(entry)
                return (
                  <li
                    key={entry.id}
                    data-testid={`bot-memory-card-${entry.id}`}
                    onDoubleClick={() => {
                      if (!isEditing) startEditing(entry)
                    }}
                    className={cn(
                      'group relative flex flex-col gap-1.5 rounded-lg border-[0.5px] bg-card px-3 py-2.5 shadow-control transition-colors duration-150 ease-out',
                      isEditing
                        ? 'border-foreground/25 ring-1 ring-inset ring-foreground/[0.1]'
                        : 'border-border hover:border-foreground/15 hover:bg-foreground/[0.02]'
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-2xs tabular-nums text-muted-foreground">
                        {stamp}
                      </span>
                      {!isEditing ? (
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100">
                          <button
                            type="button"
                            aria-label={`编辑记忆 ${entry.content}`}
                            data-testid={`bot-memory-edit-${entry.id}`}
                            disabled={controlsDisabled}
                            onClick={(event) => {
                              event.stopPropagation()
                              startEditing(entry)
                            }}
                            className={cn(
                              'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50',
                              FOCUS_RING_CLASS
                            )}
                          >
                            <Edit size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={`删除记忆 ${entry.content}`}
                            data-testid={`bot-memory-delete-${entry.id}`}
                            disabled={controlsDisabled}
                            onClick={(event) => {
                              event.stopPropagation()
                              void handleDelete(entry)
                            }}
                            className={cn(
                              'inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-destructive/10 hover:text-destructive disabled:opacity-50',
                              FOCUS_RING_CLASS
                            )}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {isEditing ? (
                      <div className="flex flex-col gap-2">
                        <Textarea
                          ref={editInputRef}
                          aria-label="编辑记忆内容"
                          value={editDraft}
                          onChange={(event) => setEditDraft(event.target.value)}
                          onKeyDown={handleEditKeyDown}
                          rows={3}
                          disabled={controlsDisabled}
                          className="bg-background/60 text-xs leading-relaxed"
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={controlsDisabled}
                            onClick={() => {
                              setEditingId(null)
                              setEditDraft('')
                            }}
                          >
                            取消
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="default"
                            data-testid={`bot-memory-save-${entry.id}`}
                            disabled={controlsDisabled || !editDraft.trim()}
                            onClick={() => void handleConfirmEdit()}
                          >
                            保存
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                        {entry.content}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : (
        /* Tab 2: Memory History (date-grouped changelog) */
        <div data-testid="bot-memory-history-panel" className="flex flex-col gap-3">
          {loadingHistory ? (
            <p className="py-8 text-center text-xs text-muted-foreground">正在加载历史记录…</p>
          ) : groupedChangelog.length === 0 ? (
            <div
              data-testid="bot-memory-history-empty"
              className="flex flex-col items-center gap-2 rounded-lg border-[0.5px] border-dashed border-border px-4 py-8 text-center"
            >
              <History size={16} aria-hidden="true" className="text-muted-foreground/70" />
              <div className="flex flex-col gap-0.5">
                <p className="text-xs font-medium text-foreground">暂无记忆变更记录</p>
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  新增、修改或遗忘记忆后，会按日期倒序记录在这里。
                </p>
              </div>
            </div>
          ) : (
            groupedChangelog.map((group) => (
              <section
                key={group.date}
                data-testid={`bot-memory-history-group-${group.date}`}
                aria-label={group.date}
                className="flex flex-col gap-2"
              >
                <div className="flex items-center gap-2 px-0.5">
                  <span className="font-mono text-2xs font-medium tabular-nums text-muted-foreground">
                    {group.date}
                  </span>
                  <span aria-hidden="true" className="h-[0.5px] flex-1 bg-border" />
                  <span className="text-2xs tabular-nums text-muted-foreground">
                    {group.items.length} 条
                  </span>
                </div>

                <ul className="flex flex-col gap-2">
                  {group.items.map((item) => {
                    const clock = formatChangelogClock(item.createdAt)
                    return (
                      <li
                        key={item.id}
                        data-testid={`bot-memory-changelog-${item.id}`}
                        data-op={item.op}
                        className="flex flex-col gap-1.5 rounded-lg border-[0.5px] border-border bg-card px-3 py-2.5 shadow-control"
                      >
                        <div className="flex items-center gap-2">
                          <ChangelogBadge op={item.op} />
                          <span className="text-2xs text-muted-foreground">
                            {item.actor === 'bot' ? 'Bot' : '你'}
                          </span>
                          {clock ? (
                            <time
                              dateTime={new Date(item.createdAt).toISOString()}
                              className="ml-auto font-mono text-2xs tabular-nums text-muted-foreground"
                            >
                              {clock}
                            </time>
                          ) : null}
                        </div>

                        {item.op === 'edit' && item.previousContent ? (
                          <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground line-through">
                            {item.previousContent}
                          </p>
                        ) : null}

                        <p
                          className={cn(
                            'whitespace-pre-wrap break-words text-xs leading-relaxed',
                            item.op === 'forget'
                              ? 'text-secondary-foreground line-through decoration-destructive/45'
                              : 'text-foreground'
                          )}
                        >
                          {item.content}
                        </p>
                      </li>
                    )
                  })}
                </ul>
              </section>
            ))
          )}
        </div>
      )}
    </SettingsSection>
  )
}
