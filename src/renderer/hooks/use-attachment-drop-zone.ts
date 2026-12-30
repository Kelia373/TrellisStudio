import { type DragEvent, useCallback, useRef, useState } from 'react'
import {
  dataTransferFilePaths,
  dataTransferFiles
} from '@/components/chat/use-composer-attachments'

/** Props to spread on the composer container element that owns the drop zone. */
export interface AttachmentDropZoneProps {
  onDragEnter: () => void
  onDragLeave: () => void
  onDragOver: ((event: DragEvent<HTMLDivElement>) => void) | undefined
  onDrop: (event: DragEvent<HTMLDivElement>) => void
}

/**
 * Drag feedback + drop handling for the attachment drop zone shared by the
 * Agent Chat input and the new-thread launcher (parity with ChatInputBar): a
 * depth counter tracks nested dragenter/dragleave pairs so the overlay hides
 * only when the drag fully leaves the composer. Returns the `dragActive` flag
 * — each call site renders its own overlay chrome — and the props to spread
 * on the composer container.
 */
export function useAttachmentDropZone(opts: {
  canDropPaste: boolean
  addFiles: (files: FileList | File[]) => Promise<void>
  /** Optional local-path channel (Project Explorer / native drag payloads). */
  addPaths?: (paths: readonly string[]) => Promise<void>
}): { dragActive: boolean; dropProps: AttachmentDropZoneProps } {
  const { canDropPaste, addFiles, addPaths } = opts
  const [dragActive, setDragActive] = useState(false)
  const dragDepth = useRef(0)
  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      dragDepth.current = 0
      setDragActive(false)
      if (!canDropPaste) return
      const paths = addPaths ? dataTransferFilePaths(e.dataTransfer) : []
      const files = dataTransferFiles(e.dataTransfer)
      if (paths.length === 0 && files.length === 0) return
      e.preventDefault()
      if (paths.length > 0 && addPaths) void addPaths(paths)
      if (files.length > 0) void addFiles(files)
    },
    [canDropPaste, addFiles, addPaths]
  )
  const handleDragEnter = useCallback(() => {
    if (!canDropPaste) return
    dragDepth.current += 1
    setDragActive(true)
  }, [canDropPaste])
  const handleDragLeave = useCallback(() => {
    if (!canDropPaste) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragActive(false)
  }, [canDropPaste])
  return {
    dragActive,
    dropProps: {
      onDragEnter: handleDragEnter,
      onDragLeave: handleDragLeave,
      onDragOver: canDropPaste ? (e) => e.preventDefault() : undefined,
      onDrop: handleDrop
    }
  }
}
