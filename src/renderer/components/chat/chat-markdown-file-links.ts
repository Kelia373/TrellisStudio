import { findFilePathMatches } from '@/lib/file-path-links'
import { localLinkPath } from '@/lib/local-link-path'

export { localLinkPath } from '@/lib/local-link-path'

/**
 * Escape `& < > "` so interpolated path/alt/url values cannot break out of
 * the raw HTML we emit for `termul-file-path` / `termul-media` elements.
 */
export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

type MarkdownNode = {
  type: string
  value?: string
  url?: string
  children?: MarkdownNode[]
}

/**
 * Raw HTML for a custom element the sanitizer keeps and harden ignores. The
 * visible label defaults to the path (bare prose paths); markdown links pass
 * their link text.
 */
export function termulFilePathTag(path: string, label: string = path): string {
  return `<termul-file-path data-path="${escapeHtmlAttribute(path)}">${escapeHtmlAttribute(label)}</termul-file-path>`
}

/** `remarkTermulMedia` has already turned images into `<termul-media>` html when it runs first. */
function containsImage(node: MarkdownNode): boolean {
  return (
    node.type === 'image' ||
    (node.type === 'html' && (node.value ?? '').startsWith('<termul-media')) ||
    (node.children ?? []).some(containsImage)
  )
}

function nodeText(node: MarkdownNode): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? ''
  return (node.children ?? []).map(nodeText).join('')
}

function linkToFileButton(node: MarkdownNode): MarkdownNode | null {
  // Image links (badges) keep the default link pipeline so the image survives.
  if (containsImage(node)) return null
  const path = localLinkPath(node.url ?? '')
  if (path === null) return null
  const label = nodeText(node).trim() || path
  return { type: 'html', value: termulFilePathTag(path, label) }
}

function splitTextNode(node: MarkdownNode): MarkdownNode[] {
  const value = node.value ?? ''
  const matches = findFilePathMatches(value)
  if (matches.length === 0) return [node]

  const result: MarkdownNode[] = []
  let cursor = 0

  for (const match of matches) {
    if (match.start > cursor) {
      result.push({ type: 'text', value: value.slice(cursor, match.start) })
    }
    result.push({ type: 'html', value: termulFilePathTag(match.text) })
    cursor = match.start + match.text.length
  }

  if (cursor < value.length) {
    result.push({ type: 'text', value: value.slice(cursor) })
  }

  return result
}

function transformNode(node: MarkdownNode): MarkdownNode[] {
  if (node.type === 'text') return splitTextNode(node)
  if (node.type === 'link') {
    const button = linkToFileButton(node)
    return [button ?? node]
  }
  if (node.type === 'code' || node.type === 'html') return [node]

  if (!node.children) return [node]
  node.children = node.children.flatMap(transformNode)
  return [node]
}

/**
 * Streamdown remark plugin that turns prose path tokens into
 * `<termul-file-path data-path>` raw-HTML nodes. Unlike an href marker, the
 * custom element survives streamdown's `rehype-sanitize` (registered via the
 * `allowedTags` prop) and `rehype-harden` never sees an `a`/`img` to block.
 */
export function remarkFilePathLinks(): (tree: MarkdownNode) => void {
  return (tree) => {
    if (tree.children) tree.children = tree.children.flatMap(transformNode)
  }
}
