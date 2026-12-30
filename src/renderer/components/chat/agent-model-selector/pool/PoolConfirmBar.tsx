import { Button } from '@/components/ui/button'
import {
  cancelPendingPoolSwitch,
  clearPoolCooldownsAndRetry,
  confirmPendingPoolSwitch,
  dismissPoolExhausted
} from '@/stores/pool-routing-actions'
import { useSessionBindingsStore } from '@/stores/session-bindings-store'

export const OPEN_OUTSIDE_MODELS_EVENT = 'trellis:open-outside-models'

/**
 * Lightweight inline bar above the composer for routed sessions:
 * - `requireConfirm` switch gate: confirm or stay on the current channel;
 * - `POOL_EXHAUSTED`: clear cooldowns & retry, or pick an out-of-pool model.
 */
export function PoolConfirmBar({ sessionId }: { sessionId: string }): React.JSX.Element | null {
  const confirm = useSessionBindingsStore((state) => state.pendingConfirms[sessionId] ?? null)
  const exhausted = useSessionBindingsStore((state) => state.exhausted[sessionId] ?? null)
  if (!confirm && !exhausted) return null

  if (confirm) {
    return (
      <div
        data-testid="pool-confirm-bar"
        role="status"
        className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground"
      >
        <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          当前渠道触发限流{confirm.fromLabel ? `（${confirm.fromLabel}）` : ''}，确认切换到{' '}
          <span className="font-medium">
            {confirm.slot.accountId} · {confirm.slot.modelId}
          </span>
          ？
        </span>
        <Button
          type="button"
          size="xs"
          variant="default"
          data-testid="pool-confirm-accept"
          onClick={() => void confirmPendingPoolSwitch(sessionId)}
        >
          确认切换
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-testid="pool-confirm-cancel"
          onClick={() => cancelPendingPoolSwitch(sessionId)}
        >
          保持当前
        </Button>
      </div>
    )
  }

  if (!exhausted) return null
  return (
    <div
      data-testid="pool-exhausted-bar"
      role="status"
      className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
      <span className="min-w-0 flex-1">{exhausted.message}</span>
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="pool-exhausted-clear-retry"
        onClick={() => void clearPoolCooldownsAndRetry(sessionId)}
      >
        解除冷却重试
      </Button>
      <Button
        type="button"
        size="xs"
        variant="default"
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
        variant="ghost"
        aria-label="关闭提示"
        onClick={() => dismissPoolExhausted(sessionId)}
      >
        关闭
      </Button>
    </div>
  )
}
