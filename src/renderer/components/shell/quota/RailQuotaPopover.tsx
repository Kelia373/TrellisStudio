import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react'
import { SegmentedTrack } from '@/components/chat/agent-model-selector/SegmentedTrack'
import { ChevronRight, ChevronsDownUp, RefreshCw } from '@/components/icons'
import { PERCENT_TEXT } from '@/components/settings/provider/account-status'
import { useRailCollapsed } from '@/components/shell/rail/rail-density'
import { RailHoverTooltipContent } from '@/components/shell/rail/rail-hover-panel'
import { type RailButtonSize, railButtonClass } from '@/components/shell/rail-button'
import { AnimatedMenuContent, flyoutMotion } from '@/components/ui/animated-menu-content'
import {
  MENU_ITEM_CLASS,
  MENU_SEPARATOR_CLASS,
  OVERLAY_PANEL_SURFACE_CLASS
} from '@/components/ui/menu-styles'
import { FOCUS_RING_CLASS, QUIET_ICON_BUTTON_CLASS } from '@/components/ui/panel-styles'
import { Popover, PopoverTrigger } from '@/components/ui/popover'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTouchPrimaryPointer } from '@/hooks/use-touch-primary-pointer'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { useAppLanguage } from '@/stores/app-settings-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { QuotaBar, QuotaFlyoutPanel } from './QuotaFlyoutPanel'
import { QuotaProviderIcon } from './QuotaProviderIcon'
import { QuotaRingIcon } from './QuotaRingIcon'
import {
  displayPercent,
  type ProviderQuotaSummary,
  type QuotaDensity,
  type QuotaDisplayMode,
  type QuotaProviderId
} from './quota-summary'
import { useQuotaOverview } from './use-quota-overview'

/** Minimum viewport width needed to display Level-1 (348px) + gap (8px) + Level-2 (340px) side-by-side. */
const NARROW_VIEWPORT_QUERY = '(max-width: 740px)'
const FLYOUT_CLOSE_DELAY_MS = 120
const MAX_L1_WINDOWS = 4

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(NARROW_VIEWPORT_QUERY).matches
      : false
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia(NARROW_VIEWPORT_QUERY)
    const update = (): void => setNarrow(mql.matches)
    update()
    mql.addEventListener?.('change', update)
    return () => mql.removeEventListener?.('change', update)
  }, [])
  return narrow
}

function ProviderOverviewRow({
  provider,
  mode,
  density,
  active,
  touch,
  rowRef,
  onEnter,
  onLeave,
  onSelect,
  onKeyDown
}: {
  provider: ProviderQuotaSummary
  mode: QuotaDisplayMode
  density: QuotaDensity
  active: boolean
  touch: boolean
  rowRef: (node: HTMLButtonElement | null) => void
  onEnter: () => void
  onLeave: () => void
  onSelect: () => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
}): React.JSX.Element {
  const tr = useT()
  const activeWindows = (provider.activeAccount?.windows ?? []).slice(0, MAX_L1_WINDOWS)
  const primary = provider.primaryWindow

  if (density === 'compact') {
    const shownPct = primary ? displayPercent(primary.usedPercent, mode) : null
    return (
      <button
        ref={rowRef}
        type="button"
        data-testid={`quota-provider-row-${provider.id}`}
        data-active={active ? 'true' : undefined}
        aria-haspopup="true"
        aria-expanded={active}
        onMouseEnter={onEnter}
        onMouseLeave={onLeave}
        onFocus={onEnter}
        onClick={onSelect}
        onKeyDown={onKeyDown}
        className={cn(
          'flex w-full items-center gap-2 rounded-lg px-2 text-left text-xs leading-4 transition-colors duration-150 ease-out',
          touch ? 'min-h-11 py-2.5' : 'min-h-8 py-1.5',
          active ? 'bg-foreground/[0.06] text-foreground' : 'hover:bg-foreground/[0.06]',
          FOCUS_RING_CLASS
        )}
      >
        <QuotaProviderIcon iconKey={provider.iconKey} name={provider.name} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{provider.name}</span>
        {primary && shownPct !== null ? (
          <div className="flex shrink-0 items-center gap-2">
            <QuotaBar
              usedPercent={primary.usedPercent}
              tone={primary.tone}
              mode={mode}
              label={`${provider.name} ${primary.label}`}
              className="w-13"
            />
            <span
              className={cn('w-8 text-right font-medium tabular-nums', PERCENT_TEXT[primary.tone])}
            >
              {shownPct}%
            </span>
          </div>
        ) : (
          <span className="shrink-0 text-muted-foreground">{tr(provider.statusLabel)}</span>
        )}
        <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
      </button>
    )
  }

  return (
    <button
      ref={rowRef}
      type="button"
      data-testid={`quota-provider-row-${provider.id}`}
      data-active={active ? 'true' : undefined}
      aria-haspopup="true"
      aria-expanded={active}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onFocus={onEnter}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={cn(
        'flex w-full flex-col rounded-lg px-2 py-2 text-left text-xs leading-4 transition-colors duration-150 ease-out',
        touch && 'min-h-11',
        active ? 'bg-foreground/[0.06] text-foreground' : 'hover:bg-foreground/[0.06]',
        FOCUS_RING_CLASS
      )}
    >
      <div className="flex w-full items-center gap-2">
        <QuotaProviderIcon iconKey={provider.iconKey} name={provider.name} />
        <span className="shrink-0 font-medium text-foreground">{provider.name}</span>
        {provider.nearestReset ? (
          <span className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground">
            {tr(provider.nearestReset)}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {tr(provider.statusLabel)}
          </span>
        )}
        <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
      </div>

      {activeWindows.length > 0 && (
        <div className="mt-2 grid w-full grid-cols-2 gap-x-3 gap-y-2 pl-7 pr-4">
          {activeWindows.map((win) => {
            const shownPct = displayPercent(win.usedPercent, mode)
            return (
              <div key={win.id} className="flex min-w-0 flex-col gap-1">
                <div className="flex items-baseline justify-between gap-1.5">
                  <span className="truncate text-muted-foreground">{tr(win.shortLabel)}</span>
                  <span className={cn('shrink-0 font-medium tabular-nums', PERCENT_TEXT[win.tone])}>
                    {shownPct}%
                  </span>
                </div>
                <QuotaBar
                  usedPercent={win.usedPercent}
                  tone={win.tone}
                  mode={mode}
                  label={`${provider.name} ${win.label}`}
                />
              </div>
            )
          })}
        </div>
      )}
    </button>
  )
}

export interface RailQuotaPopoverProps {
  size?: RailButtonSize
}

/**
 * Quota trigger beside the Shortcuts button in the Rail footer. Clicking opens
 * the Level-1 multi-provider overview; hovering a provider row opens a Level-2
 * detail flyout to the right with its bottom edge aligned flush with Level-1.
 */
export function RailQuotaPopover({ size = 'base' }: RailQuotaPopoverProps): React.JSX.Element {
  const tr = useT()
  const language = useAppLanguage()
  const collapsed = useRailCollapsed()
  const isTouch = useTouchPrimaryPointer()
  const isNarrow = useNarrowViewport()
  const reduced = useReducedMotion() ?? false
  const useDrilldown = isTouch || isNarrow

  const {
    providers,
    trigger,
    refreshing,
    displayMode,
    density,
    toggleDisplayMode,
    setDensity,
    refreshAll,
    refreshProvider
  } = useQuotaOverview()

  const [open, setOpen] = useState(false)
  const [tipOpen, setTipOpen] = useState(false)
  const [hoveredId, setHoveredId] = useState<QuotaProviderId | null>(null)
  const [drilldownId, setDrilldownId] = useState<QuotaProviderId | null>(null)

  const tipBlockedUntil = useRef(0)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const flyoutRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef<Partial<Record<QuotaProviderId, HTMLButtonElement | null>>>({})

  const cancelFlyoutClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const scheduleFlyoutClose = useCallback(() => {
    cancelFlyoutClose()
    closeTimerRef.current = setTimeout(() => {
      setHoveredId(null)
      closeTimerRef.current = null
    }, FLYOUT_CLOSE_DELAY_MS)
  }, [cancelFlyoutClose])

  useEffect(() => () => cancelFlyoutClose(), [cancelFlyoutClose])

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next)
      if (!next) {
        cancelFlyoutClose()
        setHoveredId(null)
        setDrilldownId(null)
      }
    },
    [cancelFlyoutClose]
  )

  const handleManageAccounts = useCallback(() => {
    handleOpenChange(false)
    useSettingsModalStore.getState().openApp('provider')
  }, [handleOpenChange])

  const hoveredProvider =
    !useDrilldown && hoveredId ? (providers.find((p) => p.id === hoveredId) ?? null) : null
  const drilldownProvider =
    useDrilldown && drilldownId ? (providers.find((p) => p.id === drilldownId) ?? null) : null

  const tooltipHint =
    trigger.percent !== null && trigger.providerName
      ? `${trigger.providerName} · ${trigger.percent}% ${displayMode === 'remaining' ? tr('left') : tr('used')}`
      : undefined

  const triggerPercentClass =
    trigger.tone === 'critical'
      ? 'text-destructive'
      : trigger.tone === 'warning'
        ? 'text-warning'
        : open
          ? 'text-foreground'
          : 'text-secondary-foreground'

  const triggerButton = collapsed ? (
    <button
      type="button"
      data-testid="rail-quota-trigger"
      aria-label="Usage and quota"
      aria-expanded={open}
      aria-haspopup="dialog"
      className={railButtonClass(open, size)}
      onClick={(event) => event.stopPropagation()}
    >
      <QuotaRingIcon percent={trigger.percent} tone={trigger.tone} />
    </button>
  ) : (
    <button
      type="button"
      data-testid="rail-quota-trigger"
      aria-label="Usage and quota"
      aria-expanded={open}
      aria-haspopup="dialog"
      className={cn(
        QUIET_ICON_BUTTON_CLASS,
        'relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium tabular-nums',
        open && 'keycap text-foreground'
      )}
      onClick={(event) => event.stopPropagation()}
    >
      <QuotaRingIcon percent={trigger.percent} tone={trigger.tone} />
      {trigger.percent !== null && <span className={triggerPercentClass}>{trigger.percent}%</span>}
    </button>
  )

  const handleRowKeyDown = (
    index: number,
    providerId: QuotaProviderId,
    event: KeyboardEvent<HTMLButtonElement>
  ): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const nextIndex =
        (index + (event.key === 'ArrowDown' ? 1 : -1) + providers.length) % providers.length
      const nextId = providers[nextIndex]?.id
      if (nextId) rowRefs.current[nextId]?.focus()
      return
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      if (useDrilldown) {
        setDrilldownId(providerId)
      } else {
        cancelFlyoutClose()
        setHoveredId(providerId)
        requestAnimationFrame(() => {
          flyoutRef.current?.querySelector<HTMLElement>('button')?.focus()
        })
      }
    }
  }

  const flyoutAnim = flyoutMotion(reduced, 'right')

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip
        open={tipOpen && !open}
        onOpenChange={(next) => {
          if (next && Date.now() < tipBlockedUntil.current) return
          setTipOpen(next)
        }}
      >
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
        </TooltipTrigger>
        {collapsed ? (
          <RailHoverTooltipContent label={tr('Usage & quota')} hint={tooltipHint} />
        ) : (
          <TooltipContent side="top" className="flex flex-col gap-0.5 px-2.5 py-1.5 text-xs">
            <span className="text-popover-foreground">{tr('Usage & quota')}</span>
            {tooltipHint && (
              <span className="tabular-nums text-muted-foreground">{tooltipHint}</span>
            )}
          </TooltipContent>
        )}
      </Tooltip>

      <AnimatedMenuContent
        open={open}
        surface="panel"
        side={collapsed ? 'right' : 'top'}
        align={collapsed ? 'end' : 'start'}
        sideOffset={8}
        aria-label={tr('Usage and quota')}
        onEscapeKeyDown={(event) => {
          if (drilldownId) {
            event.preventDefault()
            setDrilldownId(null)
            return
          }
          if (hoveredId) {
            event.preventDefault()
            const id = hoveredId
            setHoveredId(null)
            rowRefs.current[id]?.focus()
          }
        }}
        onCloseAutoFocus={() => {
          tipBlockedUntil.current = Date.now() + 150
        }}
        className="relative w-[348px] max-w-[calc(100vw-1rem)] overflow-visible text-xs leading-4"
      >
        {drilldownProvider ? (
          <QuotaFlyoutPanel
            provider={drilldownProvider}
            mode={displayMode}
            onToggleMode={toggleDisplayMode}
            onRefresh={() => void refreshProvider(drilldownProvider.id, true)}
            onManageAccounts={handleManageAccounts}
            onBack={() => setDrilldownId(null)}
            className="w-full"
          />
        ) : (
          <div data-testid="quota-popover-l1" className="flex flex-col">
            {/* Header */}
            <div className="flex items-center justify-between gap-2 px-3 pb-2 pt-2.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="font-medium text-foreground">{tr('Usage')}</span>
                <span aria-hidden="true" className="text-muted-foreground">
                  ·
                </span>
                <span className="truncate text-muted-foreground">{tr('All agents')}</span>
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => void refreshAll(true)}
                  aria-label={tr('Refresh all usage')}
                  className={cn(
                    'inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-40',
                    FOCUS_RING_CLASS
                  )}
                >
                  {refreshing ? <Spinner size={12} decorative /> : <RefreshCw size={12} />}
                </button>
              </div>

              <button
                type="button"
                data-testid="quota-mode-toggle"
                onClick={toggleDisplayMode}
                aria-label={
                  displayMode === 'remaining'
                    ? tr('Switch to used percentage')
                    : tr('Switch to remaining percentage')
                }
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-secondary-foreground transition-colors duration-150 ease-out hover:bg-foreground/[0.06] hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                <span>{displayMode === 'remaining' ? tr('Remaining') : tr('Used')}</span>
                <ChevronsDownUp size={11} className="text-muted-foreground" />
              </button>
            </div>

            {/* Detailed / Compact Segmented Switch */}
            <div className="px-2 pb-2">
              <SegmentedTrack
                id="rail-quota-density"
                label={tr('Usage detail level')}
                semantics="tabs"
                touch={isTouch}
                items={[
                  {
                    key: 'detailed',
                    label: tr('Detailed'),
                    selected: density === 'detailed',
                    onSelect: () => setDensity('detailed'),
                    testId: 'quota-density-detailed'
                  },
                  {
                    key: 'compact',
                    label: language === 'zh-CN' ? '精简' : 'Compact',
                    selected: density === 'compact',
                    onSelect: () => setDensity('compact'),
                    testId: 'quota-density-compact'
                  }
                ]}
              />
            </div>

            <div className={cn(MENU_SEPARATOR_CLASS, 'mx-0 my-0')} />

            {/* Provider List */}
            <div className="flex flex-col gap-0.5 p-1">
              {providers.map((provider, index) => (
                <ProviderOverviewRow
                  key={provider.id}
                  provider={provider}
                  mode={displayMode}
                  density={density}
                  active={!useDrilldown && hoveredId === provider.id}
                  touch={isTouch}
                  rowRef={(node) => {
                    rowRefs.current[provider.id] = node
                  }}
                  onEnter={() => {
                    if (useDrilldown) return
                    cancelFlyoutClose()
                    setHoveredId(provider.id)
                  }}
                  onLeave={() => {
                    if (useDrilldown) return
                    scheduleFlyoutClose()
                  }}
                  onSelect={() => {
                    if (useDrilldown) {
                      setDrilldownId(provider.id)
                    } else {
                      cancelFlyoutClose()
                      setHoveredId(provider.id)
                    }
                  }}
                  onKeyDown={(event) => handleRowKeyDown(index, provider.id, event)}
                />
              ))}
            </div>

            <div className={cn(MENU_SEPARATOR_CLASS, 'mx-0 my-0')} />

            {/* Footer Action */}
            <div className="p-1">
              <button
                type="button"
                data-testid="quota-manage-accounts"
                onClick={handleManageAccounts}
                className={cn(
                  MENU_ITEM_CLASS,
                  'w-full justify-between text-secondary-foreground hover:bg-foreground/[0.06] hover:text-foreground',
                  FOCUS_RING_CLASS
                )}
              >
                <span>{tr('Manage accounts…')}</span>
                <ChevronRight size={13} className="shrink-0 text-muted-foreground" />
              </button>
            </div>

            {/* Level-2 Side Flyout — bottom edge aligned flush with Level-1 */}
            <AnimatePresence>
              {hoveredProvider && (
                <motion.div
                  key={hoveredProvider.id}
                  ref={flyoutRef}
                  data-testid="quota-flyout-shell"
                  initial={flyoutAnim.initial}
                  animate={flyoutAnim.open}
                  exit={flyoutAnim.closed}
                  transition={flyoutAnim.openTransition}
                  onMouseEnter={cancelFlyoutClose}
                  onMouseLeave={scheduleFlyoutClose}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowLeft') {
                      event.preventDefault()
                      const id = hoveredProvider.id
                      setHoveredId(null)
                      rowRefs.current[id]?.focus()
                    }
                  }}
                  className={cn(
                    'absolute bottom-0 left-[calc(100%+8px)] z-10',
                    OVERLAY_PANEL_SURFACE_CLASS
                  )}
                >
                  {/* 8px invisible hover bridge between Level-1 and Level-2 */}
                  <div aria-hidden="true" className="absolute -left-2 bottom-0 top-0 w-2" />
                  <QuotaFlyoutPanel
                    provider={hoveredProvider}
                    mode={displayMode}
                    onToggleMode={toggleDisplayMode}
                    onRefresh={() => void refreshProvider(hoveredProvider.id, true)}
                    onManageAccounts={handleManageAccounts}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}
      </AnimatedMenuContent>
    </Popover>
  )
}
