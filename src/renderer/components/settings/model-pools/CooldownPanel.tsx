import { RefreshCw } from '@/components/icons'
import { Button } from '@/components/ui/button'
import type { ProviderCooldown } from '@/lib/model-pools-api'
import { useModelPoolsStore } from '@/stores/model-pools-store'

function formatUntil(untilTs: number | null | undefined): string {
  if (untilTs == null) return '—'
  return new Date(untilTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

const STATUS_LABEL: Record<ProviderCooldown['status'], string> = {
  active: '正常',
  cooldown: '冷却中',
  paused: '已暂停'
}

export function CooldownPanel(): React.JSX.Element {
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const resumeAccount = useModelPoolsStore((state) => state.resumeAccount)
  const refreshCooldowns = useModelPoolsStore((state) => state.refreshCooldowns)
  const rows = Object.values(cooldowns)
    .filter((row) => row.status !== 'active')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

  return (
    <div data-testid="cooldown-panel" className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">所有路由池与 Bot 共享同一份冷却/暂停状态。</p>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => void refreshCooldowns()}
          aria-label="刷新冷却状态"
        >
          <RefreshCw size={12} />
          刷新
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          当前没有冷却或暂停的账户。
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {rows.map((row) => (
            <li
              key={row.accountKey}
              data-testid={`cooldown-row-${row.accountKey}`}
              className="flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2"
            >
              <span
                className={
                  row.status === 'paused'
                    ? 'size-2 shrink-0 rounded-full bg-muted-foreground'
                    : 'size-2 shrink-0 rounded-full bg-warning'
                }
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium text-foreground">{row.accountKey}</div>
                <div className="truncate text-2xs text-muted-foreground">
                  {STATUS_LABEL[row.status]}
                  {row.reason ? ` · ${row.reason}` : ''}
                  {row.status === 'cooldown' ? ` · 至 ${formatUntil(row.untilTs)}` : ''}
                </div>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid={`cooldown-resume-${row.accountKey}`}
                onClick={() => void resumeAccount(row.accountKey)}
              >
                立即恢复
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
