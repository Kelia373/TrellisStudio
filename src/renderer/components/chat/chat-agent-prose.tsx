import { mermaid as mermaidPlugin } from '@streamdown/mermaid'
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  type AllowedTags,
  type Components,
  defaultRemarkPlugins,
  type LinkSafetyConfig,
  Streamdown
} from 'streamdown'

import { FileText, FolderOpen } from '@/components/icons'
import { useThrottledStreamingText } from '@/hooks/use-throttled-streaming-text'
import {
  type ChatLocalLinkResolution,
  chatLinkDisplayPath,
  openChatLocalTargetInFileManager,
  openResolvedChatLocalFile,
  resolveChatLocalLink
} from '@/lib/chat-link-actions'
import type { FilePathResolutionContext } from '@/lib/file-path-links'
import { useT } from '@/lib/i18n'
import { logFrontendError } from '@/lib/log-api'
import { isTauriContext } from '@/lib/tauri-runtime'
import { syntaxShikiPair } from '@/lib/themes/syntax-shiki'
import { cn } from '@/lib/utils'
import { useColorTheme } from '@/stores/app-settings-store'
import { ChatExternalLink } from './ChatExternalLink'
import { type ChatLinkActionItem, ChatLinkActionPopover } from './ChatLinkActionPopover'
import { ChatImageGallery, ChatMedia, MediaAltChip } from './ChatMedia'
import { chatCodePlugin } from './chat-code-plugin'
import { remarkBareLinkChips } from './chat-markdown-bare-links'
import { ChatMarkdownCode } from './chat-markdown-code'
import { remarkFilePathLinks } from './chat-markdown-file-links'
import {
  type GalleryItem,
  parseChatMarkdownBlocks,
  remarkTermulMedia
} from './chat-markdown-images'
import { ChatMarkdownTable } from './chat-markdown-table'
import { ChatMarkdownSpan } from './chat-markdown-word'
import { chatMediaFromMarkdown } from './chat-media-source'
import { LinkChip } from './LinkChip'

const MEDIA_REMARK_PLUGINS = [
  ...Object.values(defaultRemarkPlugins),
  remarkTermulMedia,
  remarkBareLinkChips
]
/** Adds prose file-path linkification when a `filePathContext` exists. */
const FILE_PATH_REMARK_PLUGINS = [
  ...Object.values(defaultRemarkPlugins),
  remarkTermulMedia,
  remarkFilePathLinks,
  remarkBareLinkChips
]

/**
 * Custom tags streamdown must keep through `rehype-sanitize`. Values are hast
 * property names (`data-path` -> `dataPath`); the tags themselves carry no
 * `href`/`src`, so `rehype-harden` never blocks them.
 */
export const STREAMDOWN_ALLOWED_TAGS: AllowedTags = {
  'termul-file-path': ['dataPath'],
  'termul-media': ['dataUrl', 'dataAlt', 'dataLinkPreview'],
  'termul-gallery': ['dataItems'],
  'termul-link': ['dataUrl']
}

function stringProp(props: Record<string, unknown>, name: string): string | undefined {
  const value = props[name]
  return typeof value === 'string' ? value : undefined
}

/**
 * Shiki syntax-highlighting for fenced code blocks. The theme pair matches
 * the active color theme (light twin, then dark twin).
 */
const CODE_PLUGIN = chatCodePlugin
/** Live Mermaid diagram rendering for ```mermaid fences. */
const MERMAID_PLUGIN = mermaidPlugin
/**
 * Plan fences are never rendered in the transcript. The sticky `PlanPanel`
 * is the only plan UI, for the live turn and for a reopened chat.
 */
const STREAMDOWN_PLUGINS = { code: CODE_PLUGIN, mermaid: MERMAID_PLUGIN }

// Copy on code blocks, plus download (save an agent-generated file); no line
// numbers (chat snippets are short). Mermaid keeps its interactive controls.
const STREAMDOWN_CONTROLS = {
  // Fenced code copy/download come from ChatMarkdownCode (IconActionButton).
  code: false,
  table: { copy: true, download: true, fullscreen: true },
  mermaid: { copy: true, download: true, fullscreen: true, panZoom: true }
} as const

const STREAMDOWN_COMPONENTS = {
  code: ChatMarkdownCode,
  span: ChatMarkdownSpan,
  table: ChatMarkdownTable
} as const

// Streamdown fadeIn, tuned to the streaming-text tokens.
// Duration = --stream-fade. Easing = --stream-ease. Word gap = --stream-gap.
// Opacity only: an animated `filter` gives every word its own render surface,
// and a long reply then holds hundreds of layers that Chromium drops tiles for.
// Active only while isAnimating is true. Settled markdown is not replayed.
const STREAMDOWN_ANIMATED = {
  animation: 'fadeIn',
  duration: 350,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
  sep: 'word',
  stagger: 12
} as const

// Links are rendered by `ChatExternalLink`; Streamdown's link safety would
// add a second, competing confirm path that opens via `window.open`.
const LINK_SAFETY_OFF: LinkSafetyConfig = { enabled: false }
const LINK_CLASS = 'wrap-anywhere font-medium text-primary underline'

function decodeFragment(href: string): string {
  try {
    return decodeURIComponent(href.slice(1))
  } catch {
    return href.slice(1)
  }
}

function scrollToFragment(messageRoot: HTMLElement | null, href: string): void {
  const id = decodeFragment(href)
  const target = id
    ? Array.from(messageRoot?.querySelectorAll('[id]') ?? []).find((element) => element.id === id)
    : undefined
  if (!target) {
    void logFrontendError({
      level: 'info',
      source: 'ChatMessage.anchorLink',
      message: `No element with id '${id}' in this message; ignoring '${href}'`
    })
    return
  }
  target.scrollIntoView({ block: 'start' })
}

export function TermulMarkdownMedia({
  url,
  alt,
  linkPreview,
  filePathContext
}: {
  url: string
  alt: string
  linkPreview: boolean
  filePathContext?: FilePathResolutionContext
}): React.JSX.Element | null {
  const cwd = filePathContext?.cwd
  const media = useMemo(() => chatMediaFromMarkdown(url, alt, cwd), [url, alt, cwd])
  if (!linkPreview) return media ? <ChatMedia media={media} /> : <MediaAltChip alt={alt} />
  if (!media) return null
  return (
    <div className="my-2">
      <ChatMedia media={media} />
    </div>
  )
}

function parseGalleryItems(raw: string | undefined): GalleryItem[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]')
    return Array.isArray(parsed)
      ? parsed.filter(
          (item): item is GalleryItem =>
            typeof item?.url === 'string' && typeof item?.alt === 'string'
        )
      : []
  } catch {
    return []
  }
}

/** Renders a `<termul-gallery>` element emitted by `remarkTermulMedia` as a strip of tiles. */
export function TermulMarkdownGallery({
  items,
  filePathContext
}: {
  /** The JSON `data-items` attribute. */
  items: string | undefined
  filePathContext?: FilePathResolutionContext
}): React.JSX.Element | null {
  const cwd = filePathContext?.cwd
  const gallery = useMemo(
    () =>
      parseGalleryItems(items).map(({ url, alt }) => {
        const media = chatMediaFromMarkdown(url, alt, cwd)
        return { alt, media: media?.kind === 'image' ? media : null }
      }),
    [items, cwd]
  )
  return gallery.length > 0 ? <ChatImageGallery items={gallery} /> : null
}

type LocalLinkState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; target: Extract<ChatLocalLinkResolution, { ok: true }> }
  | { status: 'error'; message: string }

function localLinkErrorLabel(
  result: Extract<ChatLocalLinkResolution, { ok: false }>,
  t: (text: string) => string
): string {
  if (result.reason === 'missing-context') {
    return t('Set a project or working directory to open this path.')
  }
  if (result.reason === 'unreadable') return t('Path unavailable')
  return t('Path not found')
}

/**
 * Renders a `<termul-file-path>` element emitted by `remarkFilePathLinks` as
 * the link button. Clicking opens the compact anchored action popover: files
 * offer Open file + Open in File Explorer; directories offer Open in File
 * Explorer only (a directory is never passed to openFile). The path arrives in
 * the `data-path` attribute (hast property `dataPath`).
 */
export function TermulFilePathButton({
  path,
  context,
  children
}: {
  path: string
  context: FilePathResolutionContext
  children: React.ReactNode
}): React.JSX.Element {
  const t = useT()
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const [state, setState] = useState<LocalLinkState>({ status: 'idle' })
  const displayPath = useMemo(() => chatLinkDisplayPath(path), [path])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setState({ status: 'loading' })
    void resolveChatLocalLink(path, context)
      .then((result) => {
        if (cancelled) return
        if (result.ok) {
          setState({ status: 'ready', target: result })
        } else {
          setState({ status: 'error', message: localLinkErrorLabel(result, t) })
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        void logFrontendError({
          level: 'warn',
          source: 'ChatMessage.filePathLink',
          message: `Failed to inspect ${path}: ${String(error)}`
        })
        setState({ status: 'error', message: t('Path not found') })
      })
    return () => {
      cancelled = true
    }
  }, [open, path, context, t])

  const actions = useMemo<ChatLinkActionItem[]>(() => {
    if (state.status !== 'ready') return []
    const target = state.target
    const items: ChatLinkActionItem[] = []
    if (target.kind === 'file') {
      items.push({
        id: 'open-file',
        label: t('Open file'),
        icon: <FileText aria-hidden="true" />,
        onSelect: () => {
          setOpen(false)
          void openResolvedChatLocalFile(target)
            .then((result) => {
              if (!result.ok) toast.error(result.message)
            })
            .catch((error: unknown) => {
              void logFrontendError({
                level: 'warn',
                source: 'ChatMessage.filePathLink',
                message: `Failed to open ${path}: ${String(error)}`
              })
              toast.error(t('Failed to open file'))
            })
        }
      })
    }
    if (isTauriContext()) {
      items.push({
        id: 'open-in-file-explorer',
        label: t('Open in File Explorer'),
        icon: <FolderOpen aria-hidden="true" />,
        onSelect: () => {
          setOpen(false)
          void openChatLocalTargetInFileManager(target)
            .then((result) => {
              if (!result.success) {
                toast.error(result.error || t('Could not open in file manager'))
                void logFrontendError({
                  level: 'warn',
                  source: 'ChatMessage.filePathLink',
                  message: `Could not open ${target.kind} in the file manager: ${result.code}`
                })
              }
            })
            .catch((error: unknown) => {
              toast.error(t('Could not open in file manager'))
              void logFrontendError({
                level: 'warn',
                source: 'ChatMessage.filePathLink',
                message: `Could not open ${target.kind} in the file manager: ${String(error)}`
              })
            })
        }
      })
    }
    return items
  }, [state, t, path])

  const resolvedPath = state.status === 'ready' ? state.target.path : null

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        data-testid="termul-file-path"
        data-path={path}
        aria-haspopup="dialog"
        aria-expanded={open}
        // Touch: an invisible 12px pad above and below makes the tap height
        // about 44px without moving the line (the pseudo-element takes no space).
        className="relative cursor-pointer appearance-none text-left font-medium text-primary underline underline-offset-2 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3 pointer-coarse:after:content-['']"
        title="Open in editor"
        onClick={(event) => {
          if (event.button !== 0 || event.shiftKey) return
          const selection = window.getSelection()
          if (selection && !selection.isCollapsed) return
          event.preventDefault()
          setOpen((previous) => !previous)
        }}
      >
        {children}
      </button>
      <ChatLinkActionPopover
        open={open}
        onOpenChange={setOpen}
        anchorRef={anchorRef}
        target={resolvedPath ?? displayPath}
        copyValue={resolvedPath ?? displayPath}
        copyLabel={t('Copy path')}
        actions={actions}
        status={state.status === 'loading' ? 'loading' : state.status === 'error' ? 'error' : null}
        errorLabel={state.status === 'error' ? state.message : undefined}
        testId="file-link-popover"
      />
    </>
  )
}

/**
 * Whether the reply around a markdown component is still streaming. Read
 * through context, not closed over by the `components` map: a map that changed
 * with `streaming` gave every custom component (links, media, galleries) a new
 * type at turn end, which remounted them all.
 */
const ProseStreamingContext = createContext(false)

/** A bare URL shows as favicon + page title once the reply settles; a streaming URL may be incomplete. */
function ProseLinkChip({ url }: { url: string }): React.JSX.Element {
  const streaming = useContext(ProseStreamingContext)
  return <LinkChip url={url} resolve={!streaming} />
}

/** Agent reply rendered as streaming-safe, hardened markdown via Streamdown. */
export function AgentProse({
  text: rawText,
  streaming,
  reduced,
  filePathContext,
  linkScope = '',
  className
}: {
  text: string
  streaming: boolean
  reduced: boolean
  filePathContext?: FilePathResolutionContext
  /** Stable key (the message id) so a link can be re-found after a remount. */
  linkScope?: string
  /** A spacing variant on top of `.chat-streamdown`, such as `.github-prose`. */
  className?: string
}): React.JSX.Element {
  // While streaming, the store re-renders this component on every flush (up
  // to once per frame) and Streamdown re-parses the full tail markdown on
  // each text change. Throttle the VALUE, not the component: the text fed to
  // Streamdown commits at 10 Hz trailing-edge while streaming; the turn-end
  // render commits the exact final text immediately.
  const text = useThrottledStreamingText(rawText, streaming)
  const colorTheme = useColorTheme()
  const shikiTheme = useMemo(() => syntaxShikiPair(colorTheme), [colorTheme])
  const rootRef = useRef<HTMLDivElement>(null)
  // Each streamed word fades in with its own CSS animation, and each one's
  // animationend bubbles. A Radix Presence above the reply (a collapsible)
  // answers every bubbling animationend with getComputedStyle, a forced style
  // recalc, before it checks the event's target; React's root listener also
  // dispatches each one through the tree. Nothing outside the reply listens
  // for its words, so their animation events stop at the reply.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const contain = (event: Event): void => {
      if (event.target !== root) event.stopPropagation()
    }
    root.addEventListener('animationend', contain)
    root.addEventListener('animationcancel', contain)
    return () => {
      root.removeEventListener('animationend', contain)
      root.removeEventListener('animationcancel', contain)
    }
  }, [])
  const components = useMemo<Components>(() => {
    const merged: Components = {
      ...STREAMDOWN_COMPONENTS,
      'termul-media': (props: Record<string, unknown>) => (
        <TermulMarkdownMedia
          url={stringProp(props, 'data-url') ?? ''}
          alt={stringProp(props, 'data-alt') ?? ''}
          linkPreview={stringProp(props, 'data-link-preview') === 'true'}
          filePathContext={filePathContext}
        />
      ),
      // A bare URL (see `remarkBareLinkChips`), resolved once the reply settles.
      'termul-link': (props: Record<string, unknown>) => {
        const url = stringProp(props, 'data-url') ?? ''
        return /^https?:\/\//i.test(url) ? (
          <ProseLinkChip url={url} />
        ) : (
          <>{props.children as React.ReactNode}</>
        )
      },
      'termul-gallery': (props: Record<string, unknown>) => (
        <TermulMarkdownGallery
          items={stringProp(props, 'data-items')}
          filePathContext={filePathContext}
        />
      ),
      a: ({ href, children, node: _node, className, ...props }) => {
        if (href?.startsWith('#')) {
          const { target: _target, rel: _rel, ...anchorProps } = props
          return (
            <a
              href={href}
              {...anchorProps}
              className={cn(LINK_CLASS, className)}
              data-streamdown="link"
              onClick={(event) => {
                event.preventDefault()
                scrollToFragment(rootRef.current, href)
              }}
              onAuxClick={(event) => {
                event.preventDefault()
              }}
            >
              {children}
            </a>
          )
        }
        // Streamdown's own link safety is off (see `linkSafety` below): every
        // external link, with or without a workspace, opens the compact
        // anchored action popover (system browser / Trellis browser + copy).
        const { target: _target, rel: _rel, ...anchorProps } = props
        return (
          <ChatExternalLink
            href={href}
            {...anchorProps}
            className={cn(LINK_CLASS, className)}
            data-streamdown="link"
          >
            {children}
          </ChatExternalLink>
        )
      }
    }
    if (filePathContext) {
      const context = filePathContext
      merged['termul-file-path'] = (props: Record<string, unknown>) => {
        const path = typeof props['data-path'] === 'string' ? props['data-path'] : ''
        return (
          <TermulFilePathButton path={path} context={context}>
            {props.children as React.ReactNode}
          </TermulFilePathButton>
        )
      }
    }
    return merged
  }, [filePathContext])

  return (
    <div
      ref={rootRef}
      data-i18n-ignore="true"
      className={cn('chat-streamdown min-w-0 text-sm leading-normal text-foreground', className)}
      data-external-link-scope={linkScope}
    >
      <ProseStreamingContext.Provider value={streaming}>
        {/* Always block mode: Streamdown's static mode renders one different
          tree, so settling a reply (every narration → tool boundary, every
          turn end) rebuilt its whole DOM and re-parsed all of it. In block
          mode a settled reply keeps its memoized blocks. */}
        <Streamdown
          mode="streaming"
          isAnimating={streaming}
          caret={streaming ? 'block' : undefined}
          animated={reduced ? false : STREAMDOWN_ANIMATED}
          parseIncompleteMarkdown={streaming}
          plugins={STREAMDOWN_PLUGINS}
          remarkPlugins={filePathContext ? FILE_PATH_REMARK_PLUGINS : MEDIA_REMARK_PLUGINS}
          allowedTags={STREAMDOWN_ALLOWED_TAGS}
          parseMarkdownIntoBlocksFn={parseChatMarkdownBlocks}
          controls={STREAMDOWN_CONTROLS}
          components={components}
          lineNumbers={false}
          linkSafety={LINK_SAFETY_OFF}
          shikiTheme={shikiTheme}
        >
          {text}
        </Streamdown>
      </ProseStreamingContext.Provider>
    </div>
  )
}
