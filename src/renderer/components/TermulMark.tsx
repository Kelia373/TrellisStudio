import trellisAppIcon from '@/assets/trellis-app-icon.png'

/**
 * Trellis brand mark: the approved Trellis app icon (the silver Tr script on
 * its dark rounded tile). Keeping the approved raster asset rather than
 * redrawing the mark preserves it in both light and dark themes.
 */
export function TermulMark({
  size = 22,
  className
}: {
  size?: number
  className?: string
}): React.JSX.Element {
  return (
    <img
      src={trellisAppIcon}
      width={size}
      height={size}
      alt="Trellis"
      draggable={false}
      className={className}
    />
  )
}
