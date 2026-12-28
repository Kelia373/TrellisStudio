import { codeBlockOptions } from '@blocknote/code-block'
import {
  BlockNoteEditor,
  BlockNoteSchema,
  createCodeBlockSpec,
  createExtension,
  defaultBlockSpecs,
  defaultInlineContentSpecs
} from '@blocknote/core'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createEditorFileUrlResolver } from '@/components/editor/editor-file-url'
import { createExternalLinkClickExtension } from '@/components/editor/external-link-click-extension'
import { inlineImageSpec } from '@/components/editor/inline-image-spec'
import { mermaidBlockSpec } from '@/components/editor/mermaid-block-spec'
import { areTocHeadingsEqual, type TocHeading } from '@/hooks/use-toc-headings'
import { EditorContentFlushError } from '@/lib/editor-content-flush'
import {
  currentEditorContentGeneration,
  registerPendingEditorContent
} from '@/lib/editor-pending-content'
import { requestSaveEditorFile } from '@/lib/editor-save'

export const markdownEditorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    codeBlock: createCodeBlockSpec(codeBlockOptions),
    mermaid: mermaidBlockSpec()
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    inlineImage: inlineImageSpec
  }
})

function convertMermaidBlocks(
  blocks: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return blocks.map((block) => {
    if (
      block.type === 'codeBlock' &&
      (block.props as Record<string, string> | undefined)?.language === 'mermaid'
    ) {
      const source = Array.isArray(block.content)
        ? block.content
            .map((c: Record<string, unknown>) => {
              if (c.type === 'text') return String(c.text ?? '')
              if (c.type === 'hardBreak') return '\n'
              return ''
            })
            .join('')
        : ''
      return {
        ...block,
        type: 'mermaid',
        props: { source },
        content: undefined
      }
    }
    if (Array.isArray(block.children) && block.children.length > 0) {
      return {
        ...block,
        children: convertMermaidBlocks(block.children as Array<Record<string, unknown>>)
      }
    }
    return block
  })
}

interface UseBlockNoteOptions {
  filePath: string
  initialMarkdown: string
  onChange: (markdown: string) => void
  /** A link in the document was clicked. Nothing is opened unless this does it. */
  onLinkClick?: (href: string, anchor: HTMLAnchorElement) => void
}

interface UseBlockNoteResult {
  editor: BlockNoteEditor<any, any, any>
  replaceContent: (markdown: string) => void
  flushPendingContent: () => Promise<void>
  /** Capture current body markdown without calling onChange (clears debounce). */
  capturePendingContent: () => Promise<string | null>
  /** Heading blocks. Keeps the same array while ids, levels and text stay the same. */
  headings: TocHeading[]
  scrollToBlock: (blockId: string) => void
}

/** Nearest ancestor whose overflow-y lets the user scroll it and that overflows. */
function findScrollContainer(element: HTMLElement): HTMLElement | null {
  let node = element.parentElement
  while (node) {
    const { overflowY } = getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node
    }
    node = node.parentElement
  }
  return null
}

export function useBlockNote(options: UseBlockNoteOptions): UseBlockNoteResult {
  const onChangeRef = useRef(options.onChange)
  const filePathRef = useRef(options.filePath)
  const initialMarkdownRef = useRef(options.initialMarkdown)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // A raw BlockNote edit is converted to markdown only after the 300 ms
  // debounce; until then the store still holds the previous buffer. Track the
  // pending change so close prompts / app-close do not miss it.
  const pendingChangeRef = useRef(false)
  // Content-session generation this editor belongs to and the generation the
  // pending edit/debounce was armed under. Project switch bumps the module
  // generation before swapping stores, so stale conversions/flushes drop.
  const hookGenerationRef = useRef(currentEditorContentGeneration())
  const pendingGenerationRef = useRef(hookGenerationRef.current)
  const editVersionRef = useRef(0)
  // Guard to suppress onChange during programmatic replaceBlocks calls
  const isReplacingRef = useRef(false)
  // Incrementing token to discard stale replace results
  const replaceTokenRef = useRef(0)

  const onLinkClickRef = useRef(options.onLinkClick)

  onChangeRef.current = options.onChange
  filePathRef.current = options.filePath
  onLinkClickRef.current = options.onLinkClick

  const saveShortcutExtension = useMemo(
    () =>
      createExtension(() => ({
        key: 'termulSaveShortcut',
        keyboardShortcuts: {
          'Mod-s': () => {
            void requestSaveEditorFile(filePathRef.current)
            return true
          }
        },
        tiptapExtensions: [
          createExternalLinkClickExtension((href, anchor) => onLinkClickRef.current?.(href, anchor))
        ]
      }))(),
    []
  )

  const fileUrlResolver = useMemo(() => createEditorFileUrlResolver(() => filePathRef.current), [])
  useEffect(() => fileUrlResolver.dispose, [fileUrlResolver])

  const editor = useMemo(
    () =>
      BlockNoteEditor.create({
        schema: markdownEditorSchema,
        extensions: [saveShortcutExtension],
        resolveFileUrl: fileUrlResolver.resolveFileUrl
      }),
    [saveShortcutExtension, fileUrlResolver]
  )

  const [headings, setHeadings] = useState<TocHeading[]>([])
  const refreshHeadings = useCallback((): void => {
    // Non-empty heading blocks at the top level of the document.
    const next: TocHeading[] = editor.document.flatMap((block) => {
      if (block.type !== 'heading') {
        return []
      }

      const level = typeof block.props.level === 'number' ? block.props.level : 1
      const text = block.content
        .flatMap((inlineContent) => {
          if (inlineContent.type === 'text') {
            return [inlineContent.text]
          }

          return []
        })
        .join('')
        .trim()

      if (!text) {
        return []
      }

      return [
        {
          id: block.id,
          blockId: block.id,
          level,
          text
        }
      ]
    })
    setHeadings((previous) => (areTocHeadingsEqual(previous, next) ? previous : next))
  }, [editor])

  const runReplace = useCallback(
    async (markdown: string, token: number): Promise<void> => {
      try {
        isReplacingRef.current = true
        const blocks = await editor.tryParseMarkdownToBlocks(markdown)
        if (token !== replaceTokenRef.current) return
        const processedBlocks = convertMermaidBlocks(blocks as Array<Record<string, unknown>>)
        if (token !== replaceTokenRef.current) return
        editor.replaceBlocks(editor.document, processedBlocks)
        pendingChangeRef.current = false
        refreshHeadings()
      } catch {
        // Failed to parse markdown
      } finally {
        if (token === replaceTokenRef.current) {
          requestAnimationFrame(() => {
            isReplacingRef.current = false
          })
        }
      }
    },
    [editor, refreshHeadings]
  )

  // Load initial markdown content
  // biome-ignore lint/correctness/useExhaustiveDependencies: editor identity is stable; deps track content only
  useEffect(() => {
    const token = ++replaceTokenRef.current
    void runReplace(initialMarkdownRef.current, token)
  }, [editor, runReplace])

  // Set up change listener
  useEffect(() => {
    const unsubscribe = editor.onChange(async () => {
      // The outline follows every edit; `runReplace` refreshes it after a replace.
      refreshHeadings()
      // Skip onChange events triggered by programmatic content replacement
      if (isReplacingRef.current) return

      pendingChangeRef.current = true
      pendingGenerationRef.current = currentEditorContentGeneration()
      editVersionRef.current += 1
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      debounceTimerRef.current = setTimeout(async () => {
        debounceTimerRef.current = null
        if (isReplacingRef.current) return
        const generation = pendingGenerationRef.current
        const version = editVersionRef.current
        if (generation !== currentEditorContentGeneration()) {
          pendingChangeRef.current = false
          return
        }
        try {
          const markdown = await editor.blocksToMarkdownLossy(editor.document)
          if (generation !== currentEditorContentGeneration()) {
            pendingChangeRef.current = false
            return
          }
          // A newer edit scheduled its own timer: leave pending/content to it.
          if (editVersionRef.current !== version) return
          pendingChangeRef.current = false
          onChangeRef.current(markdown)
        } catch {
          // Failed to convert to markdown
        }
      }, 300)
    })

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      if (typeof unsubscribe === 'function') {
        unsubscribe()
      }
    }
  }, [editor, refreshHeadings])

  const replaceContent = useCallback(
    async (markdown: string) => {
      const token = ++replaceTokenRef.current
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
      }
      hookGenerationRef.current = currentEditorContentGeneration()
      pendingGenerationRef.current = hookGenerationRef.current
      await runReplace(markdown, token)
    },
    [runReplace]
  )

  const capturePending = useCallback(async (): Promise<string | null> => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
      debounceTimerRef.current = null
    }
    if (isReplacingRef.current) return null
    const generation = pendingChangeRef.current
      ? pendingGenerationRef.current
      : hookGenerationRef.current
    if (generation !== currentEditorContentGeneration()) {
      pendingChangeRef.current = false
      return null
    }
    try {
      // Re-read when an edit lands while the conversion is awaiting so the
      // flushed snapshot is the latest text, not the older one.
      for (let attempts = 0; attempts < 5; attempts++) {
        const version = editVersionRef.current
        const markdown = await editor.blocksToMarkdownLossy(editor.document)
        if (generation !== currentEditorContentGeneration()) {
          pendingChangeRef.current = false
          return null
        }
        if (editVersionRef.current === version) {
          pendingChangeRef.current = false
          return markdown
        }
      }
    } catch {
      // Keep pendingChangeRef set on failure so the draft stays visible to the
      // switch/close guards until a retry conversion succeeds.
      throw new EditorContentFlushError()
    }
    // Five conversions raced newer edits: keep pendingChangeRef set so the
    // project switch cannot silently clear the uncaptured draft.
    throw new EditorContentFlushError()
  }, [editor])

  const capturePendingContent = useCallback(async (): Promise<string | null> => {
    try {
      return await capturePending()
    } catch {
      // Non-flush callers keep the previous fallback behavior; pending stays
      // set so switch/close guards still see the uncaptured draft.
      return null
    }
  }, [capturePending])

  const flushPendingContent = useCallback(async (): Promise<void> => {
    const markdown = await capturePending()
    if (markdown === null) return
    onChangeRef.current(markdown)
  }, [capturePending])

  const scrollToBlock = useCallback(
    (blockId: string): void => {
      const targetElement = editor.domElement?.querySelector<HTMLElement>(
        `[data-node-type="blockContainer"][data-id="${CSS.escape(blockId)}"]`
      )

      if (!targetElement) {
        return
      }

      try {
        editor.setTextCursorPosition(blockId, 'start')
        editor.focus()

        requestAnimationFrame(() => {
          try {
            // Scroll only the editor's own scroller. `scrollIntoView` also
            // scrolls every clipping ancestor, and an `overflow-hidden`
            // shell (the workspace <main> card) then shifts up and crops
            // the tab bar with no way for the user to scroll it back.
            const scroller = findScrollContainer(targetElement)
            if (!scroller) {
              return
            }
            const offset =
              targetElement.getBoundingClientRect().top - scroller.getBoundingClientRect().top
            scroller.scrollTo({ top: scroller.scrollTop + offset, behavior: 'smooth' })
          } catch {
            console.error('Failed to scroll TOC heading into view')
          }
        })
      } catch {
        console.error('Failed to focus TOC heading block')
      }
    },
    [editor]
  )

  useEffect(
    () => registerPendingEditorContent(options.filePath, () => pendingChangeRef.current),
    [options.filePath]
  )

  return {
    editor,
    replaceContent,
    flushPendingContent,
    capturePendingContent,
    headings,
    scrollToBlock
  }
}
