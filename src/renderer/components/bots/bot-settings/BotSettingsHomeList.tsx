/**
 * Orca-style Level 1 grouped settings list for the Bot right-panel Settings
 * sidebar. Surfaces only real, backend-wired capabilities with crisp summary
 * values, `>` drill-down cues, real `已启用` switch, and bottom danger delete.
 */

import { useEffect, useMemo } from 'react'
import { BotAvatar } from '@/components/bots/BotAvatar'
import {
  Bot as BotIcon,
  Brain,
  ChevronRight,
  Layers,
  Plug,
  ShieldCheck,
  Sparkles,
  Trash2,
  User,
  Wrench,
  Zap
} from '@/components/icons'
import { SETTINGS_CARD_CLASS } from '@/components/settings/SettingsGroup'
import { FOCUS_RING_CLASS } from '@/components/ui/panel-styles'
import { Switch } from '@/components/ui/switch'
import { useAccountAvailability } from '@/hooks/use-account-availability'
import type { PermissionBias } from '@/lib/bots-api'
import { annotatePoolSlots, isKnownCustomPool, routeDisplayName } from '@/lib/routing-model'
import { cn } from '@/lib/utils'
import { useBotConnectorsStore } from '@/stores/bot-connectors-store'
import type { BotSettingsDrillView } from '@/stores/bot-settings-drill-store'
import { useModelPoolsStore } from '@/stores/model-pools-store'
import { parseMemoryMarkdown } from './bot-memory-adapter'
import type { useBotSettings } from './use-bot-settings'

type BotSettingsController = ReturnType<typeof useBotSettings>

const PERMISSION_LABELS: Record<PermissionBias, string> = {
  'same-as-chat': '与聊天相同',
  ask: '请求批准',
  'accept-edits': '接受编辑',
  'full-access': '完全访问'
}

function DrillRow({
  icon,
  label,
  summary,
  summaryDot,
  testId,
  disabled,
  onClick
}: {
  icon: React.ReactNode
  label: string
  summary?: string
  summaryDot?: { className: string; title: string; testId?: string }
  testId: string
  disabled?: boolean
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex min-h-9 w-full items-center gap-2.5 px-3 py-2 text-left text-xs transition-colors duration-150 ease-out hover:bg-foreground/[0.03] disabled:opacity-60',
        FOCUS_RING_CLASS
      )}
    >
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate font-medium text-foreground">{label}</span>
      {summary ? (
        <span className="inline-flex max-w-[46%] shrink items-center justify-end gap-1.5 text-right text-xs tabular-nums text-muted-foreground">
          {summaryDot ? (
            <span
              role="img"
              data-testid={summaryDot.testId}
              title={summaryDot.title}
              aria-label={summaryDot.title}
              className={cn('size-1.5 shrink-0 rounded-full', summaryDot.className)}
            />
          ) : null}
          <span className="truncate">{summary}</span>
        </span>
      ) : null}
      <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-muted-foreground/75" />
    </button>
  )
}

function SettingsListGroup({
  title,
  children
}: {
  title: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section aria-label={title} className="flex flex-col gap-1.5">
      <h3 className="px-1 text-2xs font-medium text-muted-foreground">{title}</h3>
      <div
        className={cn(
          SETTINGS_CARD_CLASS,
          'flex flex-col divide-y-[0.5px] divide-border/70 overflow-hidden'
        )}
      >
        {children}
      </div>
    </section>
  )
}

export function BotSettingsHomeList({
  settings,
  onNavigate
}: {
  settings: BotSettingsController
  onNavigate: (view: Exclude<BotSettingsDrillView, 'root'>) => void
}): React.JSX.Element | null {
  const { bot, draft, busy } = settings
  const pools = useModelPoolsStore((state) => state.pools)
  const cooldowns = useModelPoolsStore((state) => state.cooldowns)
  const accountAvailability = useAccountAvailability().snapshot
  const slug = bot?.slug
  const connectorsConfig = useBotConnectorsStore((state) =>
    slug ? state.configs[slug] : undefined
  )

  useEffect(() => {
    if (!slug) return
    void useBotConnectorsStore.getState().loadConfig(slug)
  }, [slug])

  const agentSummary = useMemo(
    () => (draft ? routeDisplayName(draft.engineBinding.poolId, pools) : ''),
    [draft, pools]
  )

  const agentPoolExhausted = useMemo(() => {
    const poolId = draft?.engineBinding.poolId
    if (!isKnownCustomPool(poolId, pools)) return false
    const pool = pools.find((item) => item.id === poolId)
    if (!pool || pool.entries.length === 0) return false
    return annotatePoolSlots(pool, cooldowns, Date.now(), accountAvailability).every(
      (slot) => !slot.available
    )
  }, [draft, pools, cooldowns, accountAvailability])

  const parsedMemoryCount = useMemo(
    () => (settings.memory.trim() ? parseMemoryMarkdown(settings.memory).length : 0),
    [settings.memory]
  )

  if (!bot || !draft) return null

  const permissionSummary = PERMISSION_LABELS[draft.permissionBias] ?? '与聊天相同'

  const soulSummary = settings.soul.trim() || bot.soulBytes > 0 ? 'SOUL.md' : '未填写'
  const userSummary = draft.includeUserMd ? '已启用' : '已关闭'

  const memoryCount = parsedMemoryCount || bot.memoryLines
  const memorySummary = memoryCount > 0 ? `${memoryCount} 条` : '暂无'

  const effectiveGlobalMcpCount =
    draft.mcpMode === 'inherit'
      ? settings.mcpServers.length
      : settings.mcpServers.filter((server) =>
          draft.mcpServerIds.includes(server.id ?? server.name)
        ).length
  const mcpSummary = effectiveGlobalMcpCount > 0 ? `${effectiveGlobalMcpCount}` : '无'

  const enabledConnectorCount = connectorsConfig
    ? Number(Boolean(connectorsConfig.github.enabled)) +
      Number(Boolean(connectorsConfig.google.enabled))
    : 0
  const connectorsSummary = enabledConnectorCount > 0 ? `${enabledConnectorCount}` : '无'

  const enabledSkillsCount =
    draft.skillMode === 'inherit'
      ? settings.sharedSkills.length
      : settings.sharedSkills.filter((skill) => draft.skillNames.includes(skill.name)).length
  const skillsSummary = enabledSkillsCount > 0 ? `${enabledSkillsCount}` : '无'

  return (
    <div data-testid="bot-settings-home-list" className="flex flex-col gap-4 pb-2">
      {/* Top Identity Card -> General subpage */}
      <button
        type="button"
        data-testid="bot-settings-row-general"
        onClick={() => onNavigate('general')}
        className={cn(
          SETTINGS_CARD_CLASS,
          'flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors duration-150 ease-out hover:bg-foreground/[0.03]',
          FOCUS_RING_CLASS
        )}
      >
        <BotAvatar avatar={draft.avatar} seed={bot.slug} size="md" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-semibold text-foreground">
            {draft.name.trim() || bot.name}
          </span>
          <span className="truncate text-2xs text-muted-foreground">名称、头像与托管目录</span>
        </div>
        <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-muted-foreground/75" />
      </button>

      {/* Group 1: 智能体 */}
      <SettingsListGroup title="智能体">
        <DrillRow
          icon={<BotIcon size={14} aria-hidden="true" />}
          label="智能体 & 模型"
          summary={agentSummary}
          summaryDot={
            agentPoolExhausted
              ? {
                  className: 'bg-destructive',
                  title: '该路由池当前无可用槽位',
                  testId: 'bot-settings-agent-exhausted-dot'
                }
              : undefined
          }
          testId="bot-settings-row-agent"
          onClick={() => onNavigate('agent')}
        />
        <DrillRow
          icon={<ShieldCheck size={14} aria-hidden="true" />}
          label="权限"
          summary={permissionSummary}
          testId="bot-settings-row-permission"
          onClick={() => onNavigate('permission')}
        />
        <div
          data-testid="bot-settings-row-enabled"
          className="flex min-h-9 w-full items-center gap-2.5 px-3 py-2 text-xs"
        >
          <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
            <Zap size={14} aria-hidden="true" />
          </span>
          <label
            htmlFor="bot-settings-home-enabled"
            className="min-w-0 flex-1 cursor-pointer truncate font-medium text-foreground"
          >
            已启用
          </label>
          <Switch
            id="bot-settings-home-enabled"
            size="sm"
            aria-label="已启用"
            checked={draft.enabled}
            disabled={busy}
            onCheckedChange={(checked) => void settings.handleEnabledChange(checked)}
          />
        </div>
      </SettingsListGroup>

      {/* Group 2: 灵魂与记忆 */}
      <SettingsListGroup title="灵魂与记忆">
        <DrillRow
          icon={<Sparkles size={14} aria-hidden="true" />}
          label="灵魂"
          summary={soulSummary}
          testId="bot-settings-row-soul"
          onClick={() => onNavigate('soul')}
        />
        <DrillRow
          icon={<User size={14} aria-hidden="true" />}
          label="共享画像"
          summary={userSummary}
          testId="bot-settings-row-user"
          onClick={() => onNavigate('user')}
        />
        <DrillRow
          icon={<Brain size={14} aria-hidden="true" />}
          label="记忆"
          summary={memorySummary}
          testId="bot-settings-row-memory"
          onClick={() => onNavigate('memory')}
        />
      </SettingsListGroup>

      {/* Group 3: 能力 (连接器 / 工具 / 技能 in this exact order) */}
      <SettingsListGroup title="能力">
        <DrillRow
          icon={<Plug size={14} aria-hidden="true" />}
          label="连接器"
          summary={connectorsSummary}
          testId="bot-settings-row-connectors"
          onClick={() => onNavigate('connectors')}
        />
        <DrillRow
          icon={<Wrench size={14} aria-hidden="true" />}
          label="工具"
          summary={mcpSummary}
          testId="bot-settings-row-tools"
          onClick={() => onNavigate('tools')}
        />
        <DrillRow
          icon={<Layers size={14} aria-hidden="true" />}
          label="技能"
          summary={skillsSummary}
          testId="bot-settings-row-skills"
          onClick={() => onNavigate('skills')}
        />
      </SettingsListGroup>

      {/* Bottom Danger Action */}
      <div className="pt-1">
        <button
          type="button"
          data-testid="bot-settings-delete"
          disabled={busy}
          onClick={() => settings.setDeleteConfirmOpen(true)}
          className={cn(
            'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-destructive transition-colors duration-150 ease-out hover:bg-destructive/10 disabled:opacity-50',
            FOCUS_RING_CLASS
          )}
        >
          <Trash2 size={14} aria-hidden="true" className="shrink-0" />
          <span>删除 Bot…</span>
        </button>
      </div>
    </div>
  )
}
