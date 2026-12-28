/**
 * 4-layer right-click context menu for the main chat canvas:
 *
 * 1. Copy message (Y-coordinate hit-test against formal user / agent messages,
 *    excluding intermediate thinking/tool blocks; honors active text selection)
 * 2. Find (`Ctrl+F` / `⌘F`) & Copy context (all formal user + agent replies)
 * 3. Copy session ID
 * 4. Close tab (red destructive action)
 *
 * Editable fields (`<input>`, `<textarea>`, `[contenteditable]`) are left
 * untouched so native/global Copy/Cut/Paste/Select All keeps working.
 */

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { Copy, Files, Hash, Search, XCircle } from '@/components/icons'
import { isEditableContextTarget } from '@/components/shell/sidebar-context-menu-guard'
import {
  MENU_CONTENT_CLASS,
  MENU_ITEM_CLASS,
  MENU_SEPARATOR_CLASS,
  MENU_SHORTCUT_CLASS
} from '@/components/ui/menu-styles'
import { usePortalContainer } from '@/components/ui/portal-container'
import { NativeWebviewOccluder } from '@/hooks/use-native-webview-occlusion'
import type { SessionId, ToolCall } from '@/lib/acp-api'
import { serializeSelectionContexts } from '@/lib/composer/selection-context'
import { copyText } from '@/lib/copy-text'
import { stripTermulPlanFences } from '@/lib/plan-session'
import { isMac } from '@/lib/platform'
import { sanitizeDisplayText } from '@/lib/skill-tokens'
import { cn } from '@/lib/utils'
import { type ChatMessage, useAcpStore } from '@/stores/acp-store'
import { buildTimeline, consolidateThoughtGroups, groupTurnActivity } from './chat-timeline'

const FIND_SHORTCUT_LABEL = isMac ? '⌘F' : 'Ctrl+F'
const VERTICAL_HIT_PADDING_PX = 12
const VIEWPORT_MARGIN_PX = 8

/** Extract clean, copy-ready plain text from a single user or agent chat message. */
export function extractCleanMessageText(message: ChatMessage): string {
  const raw = message.blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('')
  if (message.role === 'user') {
    return sanitizeDisplayText(serializeSelectionContexts(raw)).trim()
  }
  return stripTermulPlanFences(raw).trim()
}

/**
 * Format all formal user messages and formal agent replies in chronological
 * order, excluding intermediate thoughts, tool calls, and folded turn activity.
 */
export function buildChatContextCopyText(
  messages: readonly ChatMessage[],
  toolCalls: readonly ToolCall[] = []
): string {
  const timeline = consolidateThoughtGroups(buildTimeline([...messages], [...toolCalls]))
  const grouped = groupTurnActivity(timeline, false)
  const sections: string[] = []

  for (const item of grouped) {
    if (item.kind !== 'message') continue
    const msg = item.message
    if (msg.role === 'user' && msg.subagentUpdate) continue
    if (msg.role !== 'user' && msg.role !== 'agent') continue
    const text = extractCleanMessageText(msg)
    if (!text) continue
    const speaker = msg.role === 'user' ? '用户' : '助手'
    sections.push(`${speaker}:\n${text}`)
  }

  return sections.join('\n\n')
}

export interface HitFormalMessage {
  id: string
  role: 'user' | 'agent'
  element: HTMLElement
}

/**
 * Locate the formal user/agent message aligned with `clientY` (horizontal band
 * hit-test so right-clicking margins beside a bubble still targets that
 * message). Excludes any bubble inside collapsed/expanded `TurnActivity`
 * disclosures (`[data-radix-collapsible-content]`).
 */
export function findFormalMessageAtY(
  root: HTMLElement,
  clientY: number,
  target?: EventTarget | null
): HitFormalMessage | null {
  const candidates = Array.from(
    root.querySelectorAll<HTMLElement>('[data-chat-message-id]')
  ).filter((el) => !el.closest('[data-radix-collapsible-content]'))

  let best: { hit: HitFormalMessage; distance: number } | null = null
  for (const el of candidates) {
    const id = el.getAttribute('data-chat-message-id')
    const role = el.getAttribute('data-chat-message-role')
    if (!id || (role !== 'user' && role !== 'agent')) continue
    const rect = el.getBoundingClientRect()
    if (rect.height <= 0) continue
    if (
      clientY >= rect.top - VERTICAL_HIT_PADDING_PX &&
      clientY <= rect.bottom + VERTICAL_HIT_PADDING_PX
    ) {
      const centerY = rect.top + rect.height / 2
      const distance = Math.abs(clientY - centerY)
      if (!best || distance < best.distance) {
        best = { hit: { id, role, element: el }, distance }
      }
    }
  }
  if (best) return best.hit

  // Fallback for zero-height test environments (jsdom without layout rects) when
  // the user right-clicks directly on a formal message node.
  if (target instanceof Element) {
    const direct = target.closest<HTMLElement>('[data-chat-message-id]')
    if (direct && root.contains(direct) && !direct.closest('[data-radix-collapsible-content]')) {
      const id = direct.getAttribute('data-chat-message-id')
      const role = direct.getAttribute('data-chat-message-role')
      if (id && (role === 'user' || role === 'agent')) {
        return { id, role, element: direct }
      }
    }
  }
  return null
}

function getSelectedTextInside(root: HTMLElement): string {
  if (typeof window === 'undefined' || !window.getSelection) return ''
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return ''
  const anchorNode = selection.anchorNode
  const focusNode = selection.focusNode
  if (anchorNode && !root.contains(anchorNode)) return ''
  if (focusNode && !root.contains(focusNode)) return ''
  return selection.toString().trim()
}

interface MenuSnapshot {
  x: number
  y: number
  copyText: string
  copyIsSelection: boolean
  hasContext: boolean
}

export interface UseChatCanvasContextMenuOptions {
  rootRef: RefObject<HTMLElement | null>
  sessionId: SessionId
  onOpenFind: () => void
  onCloseTab: () => void
}

export function useChatCanvasContextMenu({
  rootRef,
  sessionId,
  onOpenFind,
  onCloseTab
}: UseChatCanvasContextMenuOptions): {
  onContextMenu: (event: ReactMouseEvent<HTMLElement>) => void
  menu: React.JSX.Element | null
} {
  const [snapshot, setSnapshot] = useState<MenuSnapshot | null>(null)

  const closeMenu = useCallback(() => {
    setSnapshot(null)
  }, [])

  useEffect(() => {
    void sessionId
    setSnapshot(null)
  }, [sessionId])

  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (isEditableContextTarget(event.target)) return
      if (event.defaultPrevented) return
      const root = rootRef.current
      if (!root) return

      event.preventDefault()
      event.stopPropagation()

      const storeState = useAcpStore.getState()
      const messages = storeState.messages[sessionId] ?? []
      const toolCalls = storeState.toolCalls[sessionId] ?? []

      const selectedText = getSelectedTextInside(root)
      let resolvedCopyText = selectedText
      const copyIsSelection = selectedText.length > 0

      if (!copyIsSelection) {
        const hit = findFormalMessageAtY(root, event.clientY, event.target)
        if (hit) {
          const matched = messages.find((entry) => entry.id === hit.id)
          resolvedCopyText = matched
            ? extractCleanMessageText(matched)
            : (hit.element.innerText || hit.element.textContent || '').trim()
        }
      }

      const contextText = buildChatContextCopyText(messages, toolCalls)
      setSnapshot({
        x: event.clientX,
        y: event.clientY,
        copyText: resolvedCopyText,
        copyIsSelection,
        hasContext: contextText.length > 0
      })
    },
    [rootRef, sessionId]
  )

  const menu = snapshot ? (
    <ChatCanvasContextMenuSurface
      snapshot={snapshot}
      sessionId={sessionId}
      onClose={closeMenu}
      onOpenFind={onOpenFind}
      onCloseTab={onCloseTab}
    />
  ) : null

  return { onContextMenu, menu }
}

function ChatCanvasContextMenuSurface({
  snapshot,
  sessionId,
  onClose,
  onOpenFind,
  onCloseTab
}: {
  snapshot: MenuSnapshot
  sessionId: SessionId
  onClose: () => void
  onOpenFind: () => void
  onCloseTab: () => void
}): React.JSX.Element | null {
  const portalContainer = usePortalContainer()
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState({ left: snapshot.x, top: snapshot.y })

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    const maxLeft = Math.max(
      VIEWPORT_MARGIN_PX,
      window.innerWidth - rect.width - VIEWPORT_MARGIN_PX
    )
    const maxTop = Math.max(
      VIEWPORT_MARGIN_PX,
      window.innerHeight - rect.height - VIEWPORT_MARGIN_PX
    )
    setPosition({
      left: Math.min(Math.max(VIEWPORT_MARGIN_PX, snapshot.x), maxLeft),
      top: Math.min(Math.max(VIEWPORT_MARGIN_PX, snapshot.y), maxTop)
    })
  }, [snapshot.x, snapshot.y])

  useEffect(() => {
    const el = menuRef.current
    el?.focus()
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        menuRef.current.contains(event.target)
      ) {
        return
      }
      onClose()
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    const handleWindowBlur = (): void => onClose()
    window.addEventListener('pointerdown', handlePointerDown, { capture: true })
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, { capture: true })
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('blur', handleWindowBlur)
    }
  }, [onClose])

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)'
      ) ?? []
    )
    if (items.length === 0) return
    const currentIndex = items.findIndex((item) => item === document.activeElement)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[(currentIndex + 1) % items.length]?.focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      items[(currentIndex - 1 + items.length) % items.length]?.focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0]?.focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1]?.focus()
    }
  }

  const handleCopyMessage = (): void => {
    const text = snapshot.copyText
    const wasSelection = snapshot.copyIsSelection
    onClose()
    if (!text) return
    void copyText(text).then((ok) => {
      if (ok) toast.success(wasSelection ? '已复制选中内容' : '已复制消息')
      else toast.error('无法复制到剪贴板')
    })
  }

  const handleFind = (): void => {
    onClose()
    onOpenFind()
  }

  const handleCopyContext = (): void => {
    onClose()
    const storeState = useAcpStore.getState()
    const text = buildChatContextCopyText(
      storeState.messages[sessionId] ?? [],
      storeState.toolCalls[sessionId] ?? []
    )
    if (!text) return
    void copyText(text).then((ok) => {
      if (ok) toast.success('已复制会话上下文')
      else toast.error('无法复制会话上下文')
    })
  }

  const handleCopySessionId = (): void => {
    onClose()
    void copyText(sessionId).then((ok) => {
      if (ok) toast.success('已复制会话 ID')
      else toast.error('无法复制会话 ID')
    })
  }

  const handleCloseTab = (): void => {
    onClose()
    onCloseTab()
  }

  const itemBtnClass = cn(
    MENU_ITEM_CLASS,
    'w-full text-left hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06] focus-visible:outline-none disabled:pointer-events-none disabled:opacity-45'
  )

  const content = (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label="聊天画布菜单"
      data-chat-canvas-menu=""
      data-testid="chat-canvas-context-menu"
      onKeyDown={handleMenuKeyDown}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      style={{ position: 'fixed', left: position.left, top: position.top }}
      className={cn(
        MENU_CONTENT_CLASS,
        'z-50 w-48 outline-none animate-in fade-in-0 zoom-in-95 duration-150 motion-reduce:animate-none'
      )}
    >
      <NativeWebviewOccluder />

      {/* Layer 1: Copy message */}
      <button
        type="button"
        role="menuitem"
        disabled={!snapshot.copyText}
        data-testid="chat-ctx-copy-message"
        onClick={handleCopyMessage}
        className={itemBtnClass}
      >
        <Copy size={14} aria-hidden="true" className="mr-2 shrink-0 text-muted-foreground" />
        <span>复制消息</span>
      </button>

      <hr className={cn(MENU_SEPARATOR_CLASS, 'border-0')} />

      {/* Layer 2: Find + Copy context */}
      <button
        type="button"
        role="menuitem"
        data-testid="chat-ctx-find"
        onClick={handleFind}
        className={itemBtnClass}
      >
        <Search size={14} aria-hidden="true" className="mr-2 shrink-0 text-muted-foreground" />
        <span>查找</span>
        <span className={MENU_SHORTCUT_CLASS}>{FIND_SHORTCUT_LABEL}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        disabled={!snapshot.hasContext}
        data-testid="chat-ctx-copy-context"
        onClick={handleCopyContext}
        className={itemBtnClass}
      >
        <Files size={14} aria-hidden="true" className="mr-2 shrink-0 text-muted-foreground" />
        <span>复制上下文</span>
      </button>

      <hr className={cn(MENU_SEPARATOR_CLASS, 'border-0')} />

      {/* Layer 3: Copy session ID */}
      <button
        type="button"
        role="menuitem"
        data-testid="chat-ctx-copy-session-id"
        onClick={handleCopySessionId}
        className={itemBtnClass}
      >
        <Hash size={14} aria-hidden="true" className="mr-2 shrink-0 text-muted-foreground" />
        <span>复制会话 ID</span>
      </button>

      <hr className={cn(MENU_SEPARATOR_CLASS, 'border-0')} />

      {/* Layer 4: Close tab (destructive) */}
      <button
        type="button"
        role="menuitem"
        data-testid="chat-ctx-close-tab"
        onClick={handleCloseTab}
        className={cn(
          MENU_ITEM_CLASS,
          'w-full text-left text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10 focus-visible:text-destructive focus-visible:outline-none'
        )}
      >
        <XCircle size={14} aria-hidden="true" className="mr-2 shrink-0" />
        <span>关闭选项卡</span>
      </button>
    </div>
  )

  return createPortal(content, portalContainer ?? document.body)
}
