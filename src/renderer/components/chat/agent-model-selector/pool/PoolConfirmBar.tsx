import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { useEffect, useState } from 'react'
import { AlertTriangle, ShieldAlert } from '@/components/icons'
import { usePoolAccountChoices } from '@/components/settings/model-pools/pool-choices'
import { Button } from '@/components/ui/button'
import { effectivePoolId } from '@/lib/routing-model'
import { useAcpStore } from '@/stores/acp-store'
import { poolById, useModelPoolsStore } from '@/stores/model-pools-store'
import {
  cancelPendingPoolSwitch,
  clearPoolCooldownsAndRetry,
  confirmPendingPoolSwitch,
  dismissPoolExhausted
} from '@/stores/pool-routing-actions'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'

export const OPEN_OUTSIDE_MODELS_EVENT = 'trellis:open-outside-models'

/**
 * Lightweight inline bar mounted directly above the composer for routed sessions:
 * - `requireConfirm` switch gate: non-blocking inline confirm (left Cancel, right Confirm);
 * - `POOL_EXHAUSTED`: clear cooldowns & retry, or pick an out-of-pool model.
 */
export function PoolConfirmBar({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const confirm = useSessionBindingsStore((state) => state.pendingConfirms[sessionId] ?? null)
  const exhausted = useSessionBindingsStore((state) => state.exhausted[sessionId] ?? null)
  const binding = useSessionBindingsStore((state) => state.bindings[sessionId])
  const pools = useModelPoolsStore((state) => state.pools)
  const currentConfigId = useAcpStore(
    (state) => state.sessionIndex?.find((entry) => entry.id === sessionId)?.agentConfigId ?? null
  )
  const choices = usePoolAccountChoices()
  const reducedMotion = useReducedMotion() ?? false

  const [submitting, setSubmitting] = useState(false)
  const [retrying, setRetrying] = useState(false)

  // Allow Esc to cancel the inline confirm bar when the user is not actively typing in an input.
  useEffect(() => {
    if (!confirm) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const active = document.activeElement
      const isEditing =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      if (isEditing) return
      event.preventDefault()
      cancelPendingPoolSwitch(sessionId)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirm, sessionId])

  // Resolve human-readable target labels and slot index.
  const poolId = effectivePoolId(binding?.poolId)
  const pool = poolById(pools, poolId)
  const targetSlotIndex = confirm
    ? pool.entries.findIndex((entry) => entry.id === confirm.slot.id)
    : -1
  const targetAccount = confirm
    ? choices.find((choice) => choice.key === confirm.slot.accountId)
    : null
  const targetAccountLabel = targetAccount?.label ?? confirm?.slot.accountId ?? ''
  const targetModelLabel =
    targetAccount?.models.find((model) => model.id === confirm?.slot.modelId)?.label ??
    confirm?.slot.modelId ??
    ''
  const isCrossBody = Boolean(
    confirm && currentConfigId && confirm.slot.agentId && confirm.slot.agentId !== currentConfigId
  )

  const handleConfirm = async (): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    try {
      await confirmPendingPoolSwitch(sessionId)
    } finally {
      setSubmitting(false)
    }
  }

  const handleRetry = async (): Promise<void> => {
    if (retrying) return
    setRetrying(true)
    try {
      await clearPoolCooldownsAndRetry(sessionId)
    } finally {
      setRetrying(false)
    }
  }

  const motionProps = reducedMotion
    ? {
        initial: { opacity: 1 },
        animate: { opacity: 1 },
        exit: { opacity: 0, transition: { duration: 0 } }
      }
    : {
        initial: { opacity: 0, y: 6 },
        animate: {
          opacity: 1,
          y: 0,
          transition: { duration: 0.2, ease: [0.23, 1, 0.32, 1] as const }
        },
        exit: {
          opacity: 0,
          y: 4,
          transition: { duration: 0.14, ease: 'easeOut' as const }
        }
      }

  return (
    <AnimatePresence>
      {confirm ? (
        <motion.div
          key="pool-confirm-bar"
          {...motionProps}
          data-testid="pool-confirm-bar"
          role="region"
          aria-live="assertive"
          aria-label="路由切换确认"
          className="mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border-[0.5px] border-warning/40 bg-card px-3 py-2 text-xs leading-4 text-foreground shadow-control"
        >
          <ShieldAlert size={14} className="shrink-0 text-warning" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-muted-foreground">
            主槽位{confirm.fromLabel ? ` ${confirm.fromLabel}` : ''} 触发限流，准备切至兜底槽位
            {targetSlotIndex >= 0 ? ` #${targetSlotIndex + 1}` : ''}{' '}
            <span className="font-medium text-foreground">
              {targetAccountLabel} · {targetModelLabel}
              {confirm.slot.thinkingLevel ? ` (${confirm.slot.thinkingLevel})` : ''}
            </span>
            {isCrossBody ? '（将携带当前进度断点无缝续跑）' : ''}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={submitting}
              data-testid="pool-confirm-cancel"
              onClick={() => cancelPendingPoolSwitch(sessionId)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={submitting}
              data-testid="pool-confirm-accept"
              onClick={() => void handleConfirm()}
            >
              {submitting ? '切换中…' : '确认切换并继续'}
            </Button>
          </div>
        </motion.div>
      ) : exhausted ? (
        <motion.div
          key="pool-exhausted-bar"
          {...motionProps}
          data-testid="pool-exhausted-bar"
          role="region"
          aria-live="assertive"
          aria-label="路由池不可用"
          className="mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border-[0.5px] border-destructive/30 bg-card px-3 py-2 text-xs leading-4 text-foreground shadow-control"
        >
          <AlertTriangle size={14} className="shrink-0 text-destructive" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-secondary-foreground">{exhausted.message}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={retrying}
              aria-label="关闭提示"
              onClick={() => dismissPoolExhausted(sessionId)}
            >
              关闭
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={retrying}
              data-testid="pool-exhausted-outside"
              onClick={() => {
                useSessionBindingsStore.getState().clearExhausted(sessionId)
                window.dispatchEvent(
                  new CustomEvent(OPEN_OUTSIDE_MODELS_EVENT, { detail: { sessionId } })
                )
              }}
            >
              临时选用池外模型
            </Button>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={retrying}
              data-testid="pool-exhausted-clear-retry"
              onClick={() => void handleRetry()}
            >
              {retrying ? '恢复中…' : '解除冷却并重试'}
            </Button>
          </div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
