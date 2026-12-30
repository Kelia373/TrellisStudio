import { useEffect, useState } from 'react'
import { type BotTemplate, cachedBotTemplates, loadBotTemplates } from '@/lib/bot-templates'

export interface BotTemplatesState {
  templates: BotTemplate[]
  loading: boolean
  failed: boolean
}

/**
 * Load the built-in bot template catalog from the shared cache (or the host
 * when cold). Only runs while `enabled` is true, so ordinary chats never ask
 * for templates they will not show.
 */
export function useBotTemplates(enabled = true): BotTemplatesState {
  const [templates, setTemplates] = useState<BotTemplate[]>(() =>
    enabled ? (cachedBotTemplates() ?? []) : []
  )
  const [loading, setLoading] = useState(enabled && cachedBotTemplates() === null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!enabled) return
    const cached = cachedBotTemplates()
    if (cached) {
      setTemplates(cached)
      setLoading(false)
      setFailed(false)
      return
    }
    let alive = true
    setLoading(true)
    setFailed(false)
    void loadBotTemplates()
      .then((list) => {
        if (!alive) return
        setTemplates(list)
        setLoading(false)
      })
      .catch(() => {
        if (!alive) return
        setFailed(true)
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [enabled])

  return { templates, loading, failed }
}
