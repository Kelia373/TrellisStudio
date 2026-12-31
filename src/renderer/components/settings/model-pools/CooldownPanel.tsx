import { RefreshCw } from '@/components/icons'
import { Button } from '@/components/ui/button'
import type { ProviderCooldown } from '@/lib/model-pools-api'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { resolvePoolAccountChoice, usePoolAccountChoices } from './pool-choices'
import { formatCountdown, useCooldownTicker } from './pool-ui-helpers'

const STATUS_LABEL: Record<ProviderCooldown['status'], string> = {
  active: '可用',
  cooldown: '冷却中',
  paused: '已暂停'
}

export function CooldownPanel(): React.JSX.Element {
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const resumeAccount = useModelPoolsStore((state) => state.resumeAccount)
  const resumePoolCooldown = useModelPoolsStore((state) => state.resumePoolCooldown)
  const refreshCooldowns = useModelPoolsStore((state) => state.refreshCooldowns)
  const choices = usePoolAccountChoices()

  const rows = Object.values(cooldowns)
    .filter((row) => row.status !== 'active')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

  const hasCooling = rows.some((row) => row.status === 'cooldown')
  const nowMs = useCooldownTicker(hasCooling)

  return (
    <div data-testid="cooldown-panel" className="flex flex-col divide-y-[0.5px] divide-border/70">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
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
        <p className="px-3 py-4 text-xs text-muted-foreground">当前没有冷却或暂停的账户。</p>
      ) : (
        <ul className="flex flex-col divide-y-[0.5px] divide-border/70">
          {rows.map((row) => {
            const label = resolvePoolAccountChoice(choices, row.accountKey)?.label ?? row.accountKey
            return (
              <li
                key={row.accountKey}
                data-testid={`cooldown-row-${row.accountKey}`}
                className="flex min-h-11 items-center gap-2.5 px-3 py-2 transition-colors duration-150 ease-out hover:bg-foreground/[0.03]"
              >
                <span
                  className={
                    row.status === 'paused'
                      ? 'size-1.5 shrink-0 rounded-full bg-muted-foreground/45'
                      : 'size-1.5 shrink-0 rounded-full bg-warning'
                  }
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-medium text-foreground">{label}</div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span
                      className={
                        row.status === 'cooldown'
                          ? 'tabular-nums text-warning'
                          : 'text-muted-foreground'
                      }
                    >
                      {STATUS_LABEL[row.status]}
                      {row.status === 'cooldown' && row.untilTs != null
                        ? ` · 剩余 ${formatCountdown(row.untilTs, nowMs)}`
                        : ''}
                    </span>
                    {row.reason ? <span className="truncate">· {row.reason}</span> : null}
                  </div>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid={`cooldown-resume-${row.accountKey}`}
                  onClick={() =>
                    void (row.status === 'cooldown'
                      ? resumePoolCooldown(row.accountKey)
                      : resumeAccount(row.accountKey))
                  }
                >
                  立即恢复
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
