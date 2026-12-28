import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import type { SessionConfigOption } from '@/lib/acp-api'
import {
  armMobileOverlayBackStack,
  pressSystemBack,
  waitForSentinelDepth
} from '@/lib/test-utils/overlay-back-stack'
import type { AcpSession } from '@/stores/acp-store'
import {
  readOverlaySentinelDepth,
  useOverlayRegistration,
  useOverlayStackStore
} from '@/stores/overlay-stack-store'
import { ConfigChip, ModeChip } from './AgentHeader'

const mobileShellRef = vi.hoisted(() => ({ current: false }))
vi.mock('@/lib/log-api', () => ({ logFrontendError: vi.fn() }))
vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => mobileShellRef.current
}))

/**
 * The chip trigger (Radix sets `aria-haspopup="dialog"`). A closing menu stays
 * in the DOM for its close animation, so a row can share the chip's name.
 */
function pill(name: RegExp): HTMLElement {
  const match = screen
    .getAllByRole('button', { name })
    .find((b) => b.getAttribute('aria-haspopup') === 'dialog')
  if (!match) throw new Error(`No chip trigger named ${name}`)
  return match
}

function clickMenuOption(name: string): void {
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByText(name))
}

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    useReducedMotion: () => true
  }
})

function option(
  currentValue: string,
  options: Array<{ value: string; name: string }> = [
    { value: 'a', name: 'Alpha' },
    { value: 'b', name: 'Beta' },
    { value: 'c', name: 'Gamma' }
  ]
): SessionConfigOption {
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    options
  }
}

function session(currentModeId = 'agent'): AcpSession {
  return {
    id: 'session-1',
    agentId: 'agent-1',
    cwd: '/work',
    projectId: 'p1',
    status: 'active',
    title: null,
    activeTurn: false,
    openTurnId: null,
    modes: {
      currentModeId,
      availableModes: [
        { id: 'agent', name: 'Agent' },
        { id: 'plan', name: 'Plan' },
        { id: 'ask', name: 'Ask' }
      ]
    },
    models: null,
    configOptions: [],
    lastError: null,
    createdAt: 1
  }
}

describe('ConfigChip pending selection', () => {
  it('renders an optional leading glyph before the model label', () => {
    render(
      <ConfigChip
        option={option('a')}
        disabled={false}
        onSelect={vi.fn()}
        leading={<span data-testid="agent-leading">icon</span>}
      />
    )
    const button = screen.getByRole('button', { name: /Alpha/ })
    expect(within(button).getByTestId('agent-leading')).toBeInTheDocument()
  })

  it('shows optimistic label and spinner while onSelect is pending', async () => {
    let resolveSelect!: () => void
    const onSelect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSelect = resolve
        })
    )

    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Alpha$/))
    clickMenuOption('Beta')

    expect(onSelect).toHaveBeenCalledWith('b')
    expect(pill(/^Beta$/)).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolveSelect()
    })

    await waitFor(() => {
      expect(pill(/^Beta$/)).not.toHaveAttribute('aria-busy')
    })
  })

  it('soft-replaces: latest selection wins when a second pick happens mid-flight', async () => {
    const resolvers: Array<() => void> = []
    const onSelect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve)
        })
    )

    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Alpha$/))
    clickMenuOption('Beta')
    expect(pill(/^Beta$/)).toHaveAttribute('aria-busy', 'true')

    fireEvent.click(pill(/^Beta$/))
    clickMenuOption('Gamma')
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(pill(/^Gamma$/)).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolvers[0]?.()
    })
    // Stale first completion must not clear the second pending state.
    expect(pill(/^Gamma$/)).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolvers[1]?.()
    })
    await waitFor(() => {
      expect(pill(/^Gamma$/)).not.toHaveAttribute('aria-busy')
    })
  })

  it('reverts optimistic label when onSelect rejects', async () => {
    let rejectSelect!: (err: Error) => void
    const onSelect = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSelect = reject
        })
    )

    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Alpha$/))
    clickMenuOption('Beta')
    expect(pill(/^Beta$/)).toBeInTheDocument()

    await act(async () => {
      rejectSelect(new Error('nope'))
    })

    await waitFor(() => {
      expect(pill(/^Alpha$/)).toBeInTheDocument()
      expect(pill(/^Alpha$/)).not.toHaveAttribute('aria-busy')
    })
  })

  it('no-ops when selecting the already displayed value', async () => {
    const onSelect = vi.fn(async () => undefined)
    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Alpha$/))
    clickMenuOption('Alpha')

    expect(onSelect).not.toHaveBeenCalled()
    expect(pill(/^Alpha$/)).not.toHaveAttribute('aria-busy')
  })
})

describe('ModeChip pending selection', () => {
  it('shows a leading tier icon beside the mode label', () => {
    render(<ModeChip session={session('agent')} disabled={false} onSelect={vi.fn()} />)
    const button = pill(/^Accept edits$/)
    expect(button.querySelector('svg')).toBeTruthy()
  })

  it('shows the fixed three tiers with an inner scroll at 180px', () => {
    render(<ModeChip session={session('agent')} disabled={false} onSelect={vi.fn()} />)

    fireEvent.click(pill(/^Accept edits$/))

    const list = screen.getByTestId('mode-chip-options')
    expect(list).not.toHaveClass('max-h-[180px]')
    expect(list).toHaveClass('overflow-y-auto')
    expect(within(list).getByRole('group', { name: 'Permission mode' })).toBeInTheDocument()
  })

  it('scrolls config chip options even without maxVisibleOptions', () => {
    render(<ConfigChip option={option('a')} disabled={false} onSelect={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))

    expect(screen.getByTestId('config-chip-options')).toHaveClass(
      'max-h-[180px]',
      'overflow-y-auto'
    )
  })

  it('shows optimistic mode label while pending', async () => {
    let resolveSelect!: () => void
    const onSelect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSelect = resolve
        })
    )

    render(<ModeChip session={session('agent')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Accept edits$/))
    clickMenuOption('Plan mode')

    expect(onSelect).toHaveBeenCalledWith('plan')
    expect(pill(/^Plan mode$/)).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolveSelect()
    })

    await waitFor(() => {
      expect(pill(/^Plan mode$/)).not.toHaveAttribute('aria-busy')
    })
  })

  it('reverts optimistic mode label when onSelect rejects', async () => {
    let rejectSelect!: (err: Error) => void
    const onSelect = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSelect = reject
        })
    )

    render(<ModeChip session={session('agent')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Accept edits$/))
    clickMenuOption('Plan mode')
    expect(pill(/^Plan mode$/)).toBeInTheDocument()

    await act(async () => {
      rejectSelect(new Error('nope'))
    })

    await waitFor(() => {
      expect(pill(/^Accept edits$/)).toBeInTheDocument()
      expect(pill(/^Accept edits$/)).not.toHaveAttribute('aria-busy')
    })
  })
})

describe('mobile modal selection', () => {
  beforeEach(() => {
    mobileShellRef.current = true
  })
  afterEach(() => {
    mobileShellRef.current = false
  })

  it('opens a centered dialog with config chip options on mobile', () => {
    render(<ConfigChip option={option('a')} disabled={false} onSelect={vi.fn()} />)

    // No dialog before opening.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))

    // Modal dialog opens (not a popover — Radix Dialog renders role=dialog).
    const dialog = screen.getByRole('dialog', { name: 'Model' })
    expect(within(dialog).getByTestId('config-chip-options')).toBeInTheDocument()
    expect(within(dialog).getByText('Alpha')).toBeInTheDocument()
  })

  it('closes the modal and fires onSelect when an option is tapped', () => {
    const onSelect = vi.fn(async () => undefined)
    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    clickMenuOption('Beta')

    expect(onSelect).toHaveBeenCalledWith('b')
    expect(onSelect).toHaveBeenCalledTimes(1)
    // Modal closes after selection.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens a centered dialog with the fixed permission tiers on mobile', () => {
    render(<ModeChip session={session('agent')} disabled={false} onSelect={vi.fn()} />)

    fireEvent.click(pill(/^Accept edits$/))

    const dialog = screen.getByRole('dialog', { name: 'Permission mode' })
    expect(within(dialog).getByTestId('mode-chip-options')).toBeInTheDocument()
    expect(within(dialog).getByText('Plan mode')).toBeInTheDocument()
  })

  it('renders the search input inside the modal when showSearch is true', () => {
    // searchable + options count > maxVisibleOptions triggers showSearch
    render(
      <ConfigChip
        option={option('a')}
        disabled={false}
        onSelect={vi.fn()}
        searchable
        maxVisibleOptions={2}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByLabelText('Search models')).toBeInTheDocument()
  })

  it('applies a horizontal margin and larger max-width on the mobile modal panel', () => {
    render(<ConfigChip option={option('a')} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))

    const dialog = screen.getByRole('dialog')
    // The dialog element (DialogContent) carries the margin + larger cap so it
    // never bleeds edge-to-edge on mobile, unlike the desktop w-56 popover.
    expect(dialog.className).toContain('w-[calc(100%-2rem)]')
    expect(dialog.className).toContain('max-w-md')
    // `dvh`, not `vh`: the static unit ignores the dynamic viewport on a phone.
    expect(dialog.className).toContain('max-h-[80dvh]')
    expect(dialog.className).not.toContain('max-h-[80vh]')
  })

  it('caps every selector modal at 80dvh (config chip, promoted chip, mode chip)', () => {
    const { unmount } = render(
      <ConfigChip option={option('a')} disabled={false} onSelect={vi.fn()} />
    )
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    expect(screen.getByRole('dialog').className).toContain('max-h-[80dvh]')
    unmount()

    const promoted = render(
      <ConfigChip
        option={{ ...option('a'), category: 'thought_level' }}
        disabled={false}
        promoted
        onSelect={vi.fn()}
      />
    )
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('dialog').className).toContain('max-h-[80dvh]')
    promoted.unmount()

    render(<ModeChip session={session('agent')} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Accept edits$/ }))
    expect(screen.getByRole('dialog').className).toContain('max-h-[80dvh]')
    expect(screen.getByRole('dialog').className).not.toContain('max-h-[80vh]')
  })

  it('closes the modal without firing onSelect on dismiss (Escape)', () => {
    const onSelect = vi.fn(async () => undefined)
    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onSelect).not.toHaveBeenCalled()
  })

  it('closes the modal without firing onSelect on dismiss (close button)', () => {
    const onSelect = vi.fn(async () => undefined)
    render(<ConfigChip option={option('a')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    // The DialogContent close (X) button dismisses without selecting.
    fireEvent.click(screen.getByRole('button', { name: /Close/ }))

    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('does not open the modal when the chip is disabled', () => {
    render(<ConfigChip option={option('a')} disabled onSelect={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes the mode-chip modal and fires onSelect when an option is tapped', () => {
    const onSelect = vi.fn(async () => undefined)
    render(<ModeChip session={session('agent')} disabled={false} onSelect={onSelect} />)

    fireEvent.click(pill(/^Accept edits$/))
    clickMenuOption('Plan mode')

    expect(onSelect).toHaveBeenCalledWith('plan')
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

/** Claude Agent's modes, as `claude-agent-acp` sends them. */
function claudeSession(currentModeId = 'default'): AcpSession {
  return {
    ...session(currentModeId),
    modes: {
      currentModeId,
      availableModes: [
        { id: 'default', name: 'Manual', description: 'Always ask before making changes' },
        {
          id: 'acceptEdits',
          name: 'Accept edits',
          description: 'Automatically accept all file edits'
        },
        { id: 'plan', name: 'Plan', description: 'Create a plan before making changes' },
        { id: 'auto', name: 'Auto', description: 'Claude handles permission decisions' },
        {
          id: 'bypassPermissions',
          name: 'Bypass permissions',
          description: 'Accepts all permissions'
        }
      ]
    }
  }
}

function iconOf(element: HTMLElement): string | null {
  return element.querySelector('[data-termul-icon]')?.getAttribute('data-termul-icon') ?? null
}

describe('ModeChip mode menu (fixed permission tiers)', () => {
  beforeEach(() => {
    mobileShellRef.current = false
  })

  it('renders the fixed three tiers plus a separated plan row with canonical copy', () => {
    render(<ModeChip session={claudeSession()} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(pill(/^Ask for approval$/))

    const tiers = screen.getByRole('group', { name: 'Permission mode' })
    expect(
      within(tiers)
        .getAllByRole('button')
        .map((b) => [b.dataset.tier, b.dataset.modeId])
    ).toEqual([
      ['ask', 'default'],
      ['accept-edits', 'acceptEdits'],
      ['full-access', 'bypassPermissions']
    ])
    expect(within(tiers).getByRole('button', { name: /^Ask for approval/ })).toHaveTextContent(
      'Ask before editing files or running commands.'
    )
    expect(within(tiers).getByRole('button', { name: /^Accept edits/ })).toHaveTextContent(
      'Auto-accept file edits; running commands and risky actions still ask.'
    )
    const fullAccess = within(tiers).getByRole('button', { name: /^Full access/ })
    expect(fullAccess).toHaveTextContent('Run without asking (use with care).')
    expect(fullAccess).toBeEnabled()
    expect(fullAccess.querySelector('[data-termul-icon="ShieldAlert"]')).toHaveClass('text-warning')

    const planGroup = screen.getByRole('group', { name: 'Plan mode' })
    expect(
      within(planGroup)
        .getAllByRole('button')
        .map((b) => [b.dataset.modeId, iconOf(b)])
    ).toEqual([['plan', 'Maps']])
    expect(planGroup).toHaveTextContent('Plan carefully before executing a task.')
    // No raw engine mode names or descriptions leak into the menu.
    expect(screen.getByTestId('mode-chip-options')).not.toHaveTextContent(
      /Bypass permissions|Automatically accept all file edits|Create a plan|Claude handles/
    )
  })

  it('gives each tier its icon', () => {
    render(<ModeChip session={claudeSession()} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(pill(/^Ask for approval$/))

    const tierIcons = Object.fromEntries(
      Array.from(
        screen
          .getByRole('group', { name: 'Permission mode' })
          .querySelectorAll<HTMLElement>('[data-tier]')
      ).map((b) => [b.dataset.tier, iconOf(b)])
    )
    expect(tierIcons).toEqual({
      ask: 'Hand',
      'accept-edits': 'FileEdit',
      'full-access': 'ShieldAlert'
    })
  })

  it('marks the picked tier with the model picker fill and no tick; hover is lighter', () => {
    render(<ModeChip session={claudeSession()} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(pill(/^Ask for approval$/))

    const ask = screen.getByRole('button', { name: /^Ask for approval/, pressed: true })
    expect(ask).toHaveClass('bg-foreground/10')
    expect(ask.querySelector('[data-termul-icon="Check"]')).toBeNull()
    const plan = screen.getByRole('button', { name: /^Plan mode/, pressed: false })
    expect(plan).not.toHaveClass('bg-foreground/10')
    expect(plan).toHaveClass('hover:bg-foreground/[0.06]', 'py-1.5', 'text-left')
    expect(plan.textContent).toContain('Plan mode')
  })

  it('shows the current tier icon on the chip, in yellow for full access', () => {
    const { rerender } = render(
      <ModeChip session={claudeSession()} disabled={false} onSelect={vi.fn()} />
    )
    expect(iconOf(pill(/^Ask for approval$/))).toBe('Hand')

    rerender(
      <ModeChip session={claudeSession('bypassPermissions')} disabled={false} onSelect={vi.fn()} />
    )
    const chip = pill(/^Full access$/)
    expect(chip.querySelector('[data-termul-icon="ShieldAlert"]')).toHaveClass('text-warning')
    // Composer V2: a risky mode turns the chip into a warning pill.
    expect(chip).toHaveAttribute('data-mode-risk', 'danger')
    expect(chip).toHaveAttribute('data-permission-tier', 'full-access')
    expect(chip).toHaveClass('text-warning')
  })

  it('keeps the fixed tier structure for Cursor and Codex modes and folds unknown modes', () => {
    const s = session('agent')
    s.modes = {
      currentModeId: 'agent',
      availableModes: [
        { id: 'agent', name: 'Agent' },
        { id: 'ask', name: 'Ask' },
        { id: 'read-only', name: 'Read-only' },
        { id: 'workspace-write', name: 'Workspace access' },
        { id: 'agent-full-access', name: 'Full access' },
        { id: 'yolo-2', name: 'Something new' }
      ]
    }
    render(<ModeChip session={s} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(pill(/^Accept edits$/))

    const tiers = screen.getByRole('group', { name: 'Permission mode' })
    expect(
      within(tiers)
        .getAllByRole('button')
        .map((b) => [b.dataset.tier, b.dataset.modeId, iconOf(b)])
    ).toEqual([
      ['ask', 'ask', 'Hand'],
      ['accept-edits', 'workspace-write', 'FileEdit'],
      ['full-access', 'agent-full-access', 'ShieldAlert']
    ])
    expect(within(tiers).queryByText(/Something new/)).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Plan mode' })).not.toBeInTheDocument()
  })

  it('selects a tier via its raw mode id and closes the menu', async () => {
    const onSelect = vi.fn()
    render(<ModeChip session={claudeSession()} disabled={false} onSelect={onSelect} />)
    fireEvent.click(pill(/^Ask for approval$/))
    fireEvent.click(screen.getByRole('button', { name: /^Full access/ }))

    expect(onSelect).toHaveBeenCalledWith('bypassPermissions')
    await waitFor(() => expect(screen.queryByTestId('mode-chip-options')).toBeNull())
  })

  it('unlocks host-managed full access for engines without a native bypass mode', () => {
    const s = session('default')
    s.modes = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default', description: 'Default permission prompt flow' },
        { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
        { id: 'acceptEdits', name: 'Accept edits' }
      ]
    }
    const onSelect = vi.fn(async () => undefined)
    render(<ModeChip session={s} disabled={false} onSelect={onSelect} />)
    fireEvent.click(pill(/^Ask for approval$/))

    const fullAccess = screen.getByRole('button', { name: /Full access/ })
    expect(fullAccess).toBeEnabled()
    expect(fullAccess).toHaveAttribute('data-tier', 'full-access')
    expect(fullAccess).toHaveAttribute('data-enabled', 'true')
    expect(fullAccess).toHaveAttribute('data-host-full-access', 'true')
    expect(fullAccess).toHaveTextContent('Run without asking (use with care).')
    fireEvent.click(fullAccess)
    expect(onSelect).toHaveBeenCalledWith('__host_full_access__')
  })

  it('shows Full access when the session host full-access switch is on', () => {
    const s = session('default')
    s.modes = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'acceptEdits', name: 'Accept edits' }
      ]
    }
    s.hostFullAccess = true
    render(<ModeChip session={s} disabled={false} onSelect={vi.fn()} />)
    const chip = pill(/^Full access$/)
    expect(chip).toHaveAttribute('data-mode-risk', 'danger')
    expect(chip).toHaveAttribute('data-permission-tier', 'full-access')
    fireEvent.click(chip)
    expect(screen.getByRole('button', { name: /Full access/, pressed: true })).toBeInTheDocument()
  })
})

describe('composer menus share the dropdown motion', () => {
  beforeEach(() => {
    mobileShellRef.current = false
  })

  it('the mode menu opens with the shared dropdown motion', () => {
    render(<ModeChip session={claudeSession()} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(pill(/^Ask for approval$/))
    expect(screen.getByTestId('mode-chip-options').closest('[data-menu-motion]')).toHaveAttribute(
      'data-menu-motion',
      'dropdown'
    )
  })

  it('config chips open with the shared dropdown motion', () => {
    render(<ConfigChip option={option('a')} disabled={false} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /Alpha/ }))
    expect(screen.getByRole('dialog').closest('[data-menu-motion]')).toHaveAttribute(
      'data-menu-motion',
      'dropdown'
    )
  })
})

describe('SelectorModal over a registered sheet (mobile shell back stack)', () => {
  let cleanup: () => void

  /** Registers like MobileChatShell's sheets: own state, own close. */
  function SheetHarness(): React.JSX.Element {
    const [open, setOpen] = useState(true)
    useOverlayRegistration('files-sheet', open, () => setOpen(false))
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="bottom">
          <SheetTitle>Chat options</SheetTitle>
          <SheetDescription>Pick a model</SheetDescription>
          <ConfigChip option={option('a')} disabled={false} onSelect={vi.fn()} />
        </SheetContent>
      </Sheet>
    )
  }

  const stackIds = (): string[] => useOverlayStackStore.getState().stack.map((entry) => entry.id)

  async function openModalOverSheet(): Promise<HTMLElement> {
    render(<SheetHarness />)
    await waitForSentinelDepth(1)
    const chip = screen.getByRole('button', { name: /Alpha/ })
    chip.focus()
    fireEvent.click(chip)
    expect(screen.getByRole('dialog', { name: 'Model' })).toBeInTheDocument()
    await waitForSentinelDepth(2)
    return chip
  }

  beforeEach(() => {
    mobileShellRef.current = true
    // A route entry below the base entry, so the third back has somewhere to go.
    window.history.replaceState(null, '', '#/route-a')
    window.history.pushState(null, '', '#/base')
    cleanup = armMobileOverlayBackStack()
  })

  afterEach(() => {
    cleanup()
    mobileShellRef.current = false
  })

  it('back closes only the modal and focus returns to the chip; the next back closes the sheet; the third is a route back', async () => {
    const chip = await openModalOverSheet()
    expect(stackIds()).toHaveLength(2)

    await pressSystemBack()

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Model' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Chat options' })).toBeInTheDocument()
    expect(stackIds()).toEqual(['files-sheet'])
    await waitFor(() => expect(document.activeElement).toBe(chip))
    expect(readOverlaySentinelDepth(history.state)).toBe(1)

    await pressSystemBack()

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(stackIds()).toEqual([])
    expect(location.hash).toBe('#/base')

    // No overlay left: the third back is the router's, and closes nothing.
    await pressSystemBack()
    expect(location.hash).toBe('#/route-a')
    expect(stackIds()).toEqual([])
  })

  it('Esc closes only the modal', async () => {
    await openModalOverSheet()

    fireEvent.keyDown(document.body, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Model' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Chat options' })).toBeInTheDocument()
    expect(stackIds()).toEqual(['files-sheet'])
    // The modal's sentinel is consumed; the sheet's stays armed.
    await waitForSentinelDepth(1)
  })
})
