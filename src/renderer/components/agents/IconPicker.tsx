import { useMemo, useRef, useState } from 'react'
import { Check, Edit, Upload } from '@/components/icons'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useAgentIconCatalog } from '@/lib/agents/agent-icon-catalog'
import {
  MAX_RASTER_ICON_BYTES,
  normalizeAgentIconValue,
  sanitizeInlineAgentSvg
} from '@/lib/agents/sanitize-agent-icon'
import { cn } from '@/lib/utils'

const MAX_ICON_FILE_BYTES = 64 * 1024
/** A source raster may be larger; it is downscaled before storage. */
const MAX_RASTER_FILE_BYTES = 2 * 1024 * 1024
/** Longest edge of the stored raster avatar. */
const RASTER_MAX_EDGE = 128

interface IconPickerProps {
  value: string
  onChange: (icon: string) => void
}

/** Render a sanitized SVG icon string inline with the current text color. */
function InlineIcon({ svg, className }: { svg: string; className?: string }): React.JSX.Element {
  const sanitized = useMemo(() => sanitizeInlineAgentSvg(svg), [svg])
  return (
    <span
      className={cn('inline-flex text-foreground [&_svg]:h-full [&_svg]:w-full', className)}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: icon SVG is sanitized via sanitizeInlineAgentSvg (DOMPurify)
      dangerouslySetInnerHTML={{ __html: sanitized ?? '' }}
    />
  )
}

/** A stored icon: inline SVG, or a raster data URI (PNG/JPG/WebP). */
function IconPreview({
  value,
  className
}: {
  value: string
  className?: string
}): React.JSX.Element | null {
  const normalized = normalizeAgentIconValue(value)
  if (normalized?.kind === 'dataUri') {
    return (
      <img
        src={normalized.url}
        alt=""
        className={cn('h-full w-full rounded-sm object-contain', className)}
      />
    )
  }
  if (normalized?.kind === 'svg') return <InlineIcon svg={normalized.svg} className={className} />
  return null
}

/**
 * Downscale a picked raster to `RASTER_MAX_EDGE` and encode it as WebP (PNG
 * when the canvas has no WebP encoder). The result is what lands in `icon`.
 */
async function rasterFileToIcon(file: File): Promise<string> {
  if (typeof createImageBitmap !== 'function') throw new Error('This build cannot read images.')
  const bitmap = await createImageBitmap(file)
  try {
    const ratio = Math.min(1, RASTER_MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    const width = Math.max(1, Math.round(bitmap.width * ratio))
    const height = Math.max(1, Math.round(bitmap.height * ratio))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not prepare the image.')
    context.drawImage(bitmap, 0, 0, width, height)
    const webp = canvas.toDataURL('image/webp', 0.9)
    return webp.startsWith('data:image/webp') ? webp : canvas.toDataURL('image/png')
  } finally {
    bitmap.close?.()
  }
}

/**
 * Modal icon picker — compact trigger button, full grid in a dialog.
 * Bundled icons render as white on muted/secondary backgrounds.
 * An upload affordance lets the user pick a custom SVG file from disk;
 * uploaded SVGs are sanitized (DOMPurify + viewBox requirement) and capped
 * at 64KB. Works in both desktop and web/remote mode (hidden file input).
 */
export function IconPicker({ value, onChange }: IconPickerProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const catalog = useAgentIconCatalog()
  const selectedEntry = useMemo(() => catalog.bySvg(value), [catalog, value])
  // A non-empty value not in the bundled catalog is a custom uploaded icon
  // (SVG markup or a raster data URI).
  const isCustomSvg = value.length > 0 && !selectedEntry

  const handleSelect = (svg: string) => {
    onChange(svg)
    setOpen(false)
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const input = e.target
    setUploadError(null)

    const raster =
      file.type === 'image/png' || file.type === 'image/jpeg' || file.type === 'image/webp'
    if (raster) {
      if (file.size > MAX_RASTER_FILE_BYTES) {
        setUploadError('Image too large (max 2MB).')
        input.value = ''
        return
      }
      void (async () => {
        try {
          const dataUri = await rasterFileToIcon(file)
          if (dataUri.length > MAX_RASTER_ICON_BYTES) {
            setUploadError('Image is too detailed. Try a smaller one.')
            input.value = ''
            return
          }
          onChange(dataUri)
          setOpen(false)
        } catch (err) {
          setUploadError(err instanceof Error ? err.message : 'Failed to read the image.')
          input.value = ''
        }
      })()
      return
    }

    if (file.type !== 'image/svg+xml' && !file.name.toLowerCase().endsWith('.svg')) {
      setUploadError('Choose an SVG, PNG, JPG or WebP image.')
      input.value = ''
      return
    }

    if (file.size > MAX_ICON_FILE_BYTES) {
      setUploadError('Icon file too large (max 64KB).')
      // Reset so the same file can be re-selected after correction.
      input.value = ''
      return
    }

    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result ?? '')
      const sanitized = sanitizeInlineAgentSvg(text)
      if (!sanitized) {
        setUploadError('Invalid SVG: must be a single `<svg>` with a `viewBox`.')
        input.value = ''
        return
      }
      onChange(sanitized)
      setOpen(false)
    }
    reader.onerror = () => {
      setUploadError('Failed to read the file.')
      input.value = ''
    }
    reader.readAsText(file)
  }

  const triggerIcon = selectedEntry ? (
    <div className="flex h-9 w-9 items-center justify-center rounded-md border border-border bg-secondary p-1.5 hover:bg-secondary/80 transition-colors">
      <InlineIcon svg={selectedEntry.svg} className="h-5 w-5 text-foreground" />
    </div>
  ) : isCustomSvg ? (
    <div className="flex h-9 w-9 items-center justify-center rounded-md border border-border bg-secondary p-1.5 hover:bg-secondary/80 transition-colors">
      <IconPreview value={value} className="h-5 w-5 text-foreground" />
    </div>
  ) : (
    <div className="flex h-9 w-9 items-center justify-center rounded-md border border-dashed border-muted-foreground/40 text-muted-foreground hover:bg-secondary/60 transition-colors">
      <Edit size={14} />
    </div>
  )

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="shrink-0"
        title="Choose icon"
        aria-label="Choose icon"
      >
        {triggerIcon}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[400px] max-h-[70dvh]">
          <DialogHeader>
            <DialogTitle className="text-sm">Choose icon</DialogTitle>
          </DialogHeader>

          <div className="overflow-y-auto overscroll-contain max-h-[50dvh] -mx-2 px-2">
            <div className="grid grid-cols-6 gap-2 py-2">
              {/* "No icon" option */}
              <button
                type="button"
                onClick={() => handleSelect('')}
                className={cn(
                  'flex h-9 w-9 items-center justify-center rounded-md border text-xs text-muted-foreground transition-colors',
                  !value
                    ? 'border-primary/60 bg-primary/10 text-foreground ring-2 ring-primary/30'
                    : 'border-border hover:bg-secondary'
                )}
                title="No icon"
                aria-label="No icon"
                aria-pressed={!value}
              >
                —
              </button>

              {/* Custom (uploaded) SVG — shown when value is non-bundled */}
              {isCustomSvg && (
                <button
                  type="button"
                  onClick={() => handleSelect(value)}
                  className={cn(
                    'relative flex h-9 w-9 items-center justify-center rounded-md border p-1.5 transition-colors',
                    'border-primary/60 bg-primary/10 ring-2 ring-primary/30 text-foreground'
                  )}
                  title="Custom uploaded icon"
                  aria-label="Custom uploaded icon"
                  aria-pressed
                >
                  <IconPreview value={value} className="h-5 w-5" />
                  <Check size={10} className="absolute -right-0.5 -top-0.5 text-primary" />
                </button>
              )}

              {catalog.entries.map((entry) => {
                const isSelected = selectedEntry?.key === entry.key
                return (
                  <button
                    key={entry.key}
                    type="button"
                    onClick={() => handleSelect(entry.svg)}
                    className={cn(
                      'relative flex h-9 w-9 items-center justify-center rounded-md border p-1.5 transition-colors',
                      isSelected
                        ? 'border-primary/60 bg-primary/10 ring-2 ring-primary/30 text-foreground'
                        : 'border-border bg-muted hover:bg-muted/80 text-foreground'
                    )}
                    title={entry.label}
                    aria-label={entry.label}
                    aria-pressed={isSelected}
                  >
                    <InlineIcon svg={entry.svg} className="h-5 w-5" />
                    {isSelected && (
                      <Check size={10} className="absolute -right-0.5 -top-0.5 text-primary" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Upload affordance */}
          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-secondary transition-colors"
            >
              <Upload size={12} />
              Upload icon
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".svg,image/svg+xml,image/png,image/jpeg,image/webp"
              onChange={handleFileChange}
              className="hidden"
              aria-label="Upload custom icon"
            />
            {uploadError && (
              <p role="alert" className="text-xs text-destructive">
                {uploadError}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
