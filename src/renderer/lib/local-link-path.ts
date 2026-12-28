/**
 * Pure parsing helpers shared by chat markdown links and the link action
 * popover. They turn the URL shapes agents write (Windows drive paths in
 * either slash style, `file:///F:/...`, percent escapes, line fragments) into
 * either a local OS path or `null` for links that must stay normal URLs.
 */

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const FILE_URL_RE = /^file:/i
const LINE_FRAGMENT_RE = /^L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i
// `name.ext:42` is a file with a line suffix. The extension is required so
// numeric URI schemes such as `tel:123` / `sms:555` stay ordinary links.
const PATH_LINE_RE = /^[^:/\\]*\.[^:/\\.]+:\d+(?::\d+)?$/
const UNC_PREFIX_RE = /^[\\/]{2}/
const LINE_SUFFIX_RE = /:\d+(?::\d+)?$/

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/**
 * The local OS path a `file:` URL points at, or null when it names a remote
 * share / UNC path, has an unknown authority, or has malformed escapes.
 *
 * Accepts `file:///F:/x`, `file://localhost/F:/x`, `file://F:/x`, and POSIX
 * `file:///home/u/x` (the leading slash before a Windows drive is dropped).
 */
export function fileUrlToLocalPath(url: string): string | null {
  const trimmed = url.trim()
  if (!FILE_URL_RE.test(trimmed)) return null
  let rest = trimmed.slice('file:'.length)
  if (rest.startsWith('//')) {
    const slash = rest.indexOf('/', 2)
    const authority = slash === -1 ? rest.slice(2) : rest.slice(2, slash)
    rest = slash === -1 ? '' : rest.slice(slash)
    const localAuthority = authority === '' || authority.toLowerCase() === 'localhost'
    // `file://F:/x` is a Windows drive shorthand, not a remote host.
    if (!localAuthority) {
      if (!/^[A-Za-z]:$/.test(authority)) return null
      const decodedRest = safeDecode(rest)
      if (decodedRest === null) return null
      if (!decodedRest.startsWith('/') && !decodedRest.startsWith('\\')) return null
      const drivePath = `${authority}${decodedRest}`
      return hasControlChar(drivePath) ? null : drivePath
    }
  }
  const decoded = safeDecode(rest)
  if (decoded === null) return null
  if (!decoded.startsWith('/') && !WINDOWS_DRIVE_RE.test(decoded)) return null
  if (decoded === '/') return null
  // `file:////server/share` decodes to a UNC path: a remote share, not a local read.
  if (UNC_PREFIX_RE.test(decoded)) return null
  // Strip the leading slash from Windows drive paths (/C:/x -> C:/x).
  if (/^\/[A-Za-z]:/.test(decoded)) return decoded.slice(1)
  if (hasControlChar(decoded)) return null
  return decoded
}

/** The path and line/column a local file link points at, parsed from its text. */
const LINE_POSITION_HINT_RE =
  /(?::(?<line>\d+)(?::(?<column>\d+))?|#L(?<fragmentLine>\d+)(?:C(?<fragmentColumn>\d+))?(?:-L?\d+(?:C\d+)?)?)$/i

export function linePositionFromPath(value: string): {
  path: string
  line?: number
  column?: number
} {
  const match = value.match(LINE_POSITION_HINT_RE)
  if (!match) return { path: value }
  const groups = match.groups ?? {}
  const line = Number.parseInt(groups.line ?? groups.fragmentLine ?? '', 10)
  const rawColumn = groups.column ?? groups.fragmentColumn
  const column = rawColumn ? Number.parseInt(rawColumn, 10) : NaN
  return {
    path: value.slice(0, match.index),
    line: Number.isFinite(line) && line > 0 ? line : undefined,
    column: Number.isFinite(column) && column > 0 ? column : undefined
  }
}

/**
 * The local path a markdown link destination points at, or null when the link
 * must stay a normal link (http(s), mailto, javascript:, `#anchor`,
 * protocol-relative `//host`, remote `file://host/…`, malformed escapes).
 * A `#L<n>` fragment becomes a `:<n>` line suffix; other fragments are dropped.
 */
export function localLinkPath(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed || trimmed.startsWith('#')) return null

  const hashIndex = trimmed.indexOf('#')
  const beforeFragment = hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex)
  const fragment = hashIndex === -1 ? '' : trimmed.slice(hashIndex + 1)
  const queryIndex = beforeFragment.indexOf('?')
  const target = queryIndex === -1 ? beforeFragment : beforeFragment.slice(0, queryIndex)

  let path: string | null
  if (FILE_URL_RE.test(target)) {
    path = fileUrlToLocalPath(target)
  } else {
    path = safeDecode(target)
    if (path !== null) {
      if (UNC_PREFIX_RE.test(path)) return null
      // `a.ts:42` is a path with a line suffix, not a URI scheme.
      if (!WINDOWS_DRIVE_RE.test(path) && !PATH_LINE_RE.test(path) && URI_SCHEME_RE.test(path)) {
        return null
      }
    }
  }
  if (!path || hasControlChar(path)) return null

  const line = LINE_FRAGMENT_RE.exec(fragment)
  return line && !LINE_SUFFIX_RE.test(path) ? `${path}:${line[1]}` : path
}

/** Strip a `#fragment` / `?query` tail from a local path URL, preserving escapes in the path. */
export function stripLocalUrlSuffix(url: string): string {
  const hashIndex = url.indexOf('#')
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex)
  const queryIndex = beforeHash.indexOf('?')
  return queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex)
}
