import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acpApi, type PermissionOption, type ToolCall } from '@/lib/acp-api'
import { type PendingPermission, useAcpStore } from '@/stores/acp-store'
import { useAppSettingsStore } from '@/stores/app-settings-store'

const { mobileRef, toastError, logFrontendError } = vi.hoisted(() => ({
  mobileRef: { current: false },
  toastError: vi.fn(),
  logFrontendError: vi.fn(async () => {})
}))

vi.mock('@/hooks/use-mobile-web-shell', () => ({
  useMobileWebShell: () => mobileRef.current
}))
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }))
vi.mock('@/lib/log-api', () => ({ logFrontendError }))

import { PermissionPrompt } from './PermissionPrompt'

function perms(options: PermissionOption[] = []): PermissionOption[] {
  return options.length > 0
    ? options
    : [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
      ]
}

function commandCall(command: string, extra: Partial<ToolCall> = {}): ToolCall {
  return {
    toolCallId: 'tc-1',
    title: 'Run command',
    kind: 'execute',
    rawInput: { command },
    ...extra
  }
}

function permission(
  requestId: string,
  toolCall: unknown,
  options: PermissionOption[] = perms()
): PendingPermission {
  return {
    requestId,
    agentId: 'agent-1',
    sessionId: 's1',
    toolCall,
    options
  }
}

function mount(perm: PendingPermission): void {
  act(() => {
    useAcpStore.setState((s) => ({
      pendingPermissions: { ...s.pendingPermissions, [perm.requestId]: perm },
      toolCalls: s.toolCalls ?? {}
    }))
  })
}

let respondSpy: ReturnType<typeof vi.spyOn>
let writeText: ReturnType<typeof vi.fn>

describe('PermissionPrompt Item #261 double-layer prompt', () => {
  beforeEach(() => {
    mobileRef.current = false
    toastError.mockReset()
    logFrontendError.mockClear()
    useAppSettingsStore.getState().updateSetting('language', 'en')
    useAcpStore.setState({ pendingPermissions: {}, toolCalls: {} })
    respondSpy = vi.spyOn(acpApi, 'respondPermission').mockResolvedValue(undefined)
    writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    useAcpStore.setState({ pendingPermissions: {}, toolCalls: {} })
    useAppSettingsStore.getState().updateSetting('language', 'en')
  })

  it('flags a risky fourth line as high-risk and compound, fully expanded', () => {
    const command = 'echo start\necho safe\nls -la\nrm -rf /'
    render(<PermissionPrompt permission={permission('req-4', commandCall(command))} />)

    expect(
      screen.getByRole('heading', {
        name: /Request to run a terminal command/
      })
    ).toBeTruthy()
    expect(screen.getByText('High-risk operation')).toBeTruthy()
    expect(screen.getByText('Compound command')).toBeTruthy()
    expect(screen.queryByText('Read-only')).toBeNull()
    expect(screen.getByTestId('permission-command-text')).toHaveTextContent('rm -rf /')
    expect(screen.getByTestId('permission-risk-notice')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Expand all|Collapse/ })).toBeNull()

    const code = screen.getByTestId('permission-command-text')
    expect(code).toHaveClass('break-words', '[overflow-wrap:anywhere]')
    expect(code.className).not.toContain('break-all')
    expect(screen.getByTestId('permission-raw-command').innerHTML).not.toContain('break-all')
  })

  it('shows hidden/control characters visibly, keeps it expanded and copies the raw text', async () => {
    const raw = 'echo ok \u001b[31mred\u001b[0m \u202e\u200b.'
    const perm = permission('req-hidden', commandCall(raw))
    mount(perm)
    render(<PermissionPrompt permission={perm} />)

    const code = screen.getByTestId('permission-command-text')
    expect(code).toHaveTextContent('\u27e8U+001B\u27e9')
    expect(code).toHaveTextContent('\u27e8U+202E\u27e9')
    expect(code).toHaveTextContent('\u27e8U+200B\u27e9')
    expect(code.textContent?.endsWith('.')).toBe(true)
    expect(screen.getByTestId('permission-hidden-warning')).toBeInTheDocument()
    expect(screen.getByText('High-risk operation')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Expand all|Collapse/ })).toBeNull()

    const copy = screen.getByRole('button', { name: 'Copy original command' })
    expect(copy).toHaveClass('shrink-0')
    expect(copy.getAttribute('title')).toBe('Copy keeps the original hidden characters.')
    fireEvent.click(copy)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(raw))
  })

  it('does not treat separators inside quotes or escaped characters as a compound command', () => {
    const first = permission('req-q1', commandCall('echo "a; b | c"'))
    const { unmount } = render(<PermissionPrompt permission={first} />)
    expect(screen.getByText('Read-only')).toBeTruthy()
    expect(screen.queryByText('Compound command')).toBeNull()
    expect(screen.queryByText('High-risk operation')).toBeNull()
    expect(screen.queryByTestId('permission-risk-notice')).toBeNull()
    unmount()

    render(<PermissionPrompt permission={permission('req-q2', commandCall('echo a\\; b \\| c'))} />)
    expect(screen.getByText('Read-only')).toBeTruthy()
    expect(screen.queryByText('Compound command')).toBeNull()
  })

  it('keeps allow_always secondary, shows unknown scope, and needs two clicks to send', async () => {
    const perm = permission('req-always', commandCall('ls -la'), [
      {
        optionId: 'always',
        name: 'Always allow for this project',
        kind: 'allow_always'
      }
    ])
    mount(perm)
    render(<PermissionPrompt permission={perm} />)

    const button = screen.getByRole('button', { name: 'Always allow' })
    expect(button).not.toHaveClass('bg-primary-fill')
    expect(button.getAttribute('title')).toBe('Always allow for this project')
    expect(screen.getByTestId('permission-scope-unknown')).toHaveTextContent(
      'The scope and lifetime of this approval are not provided.'
    )

    fireEvent.click(button)
    expect(respondSpy).not.toHaveBeenCalled()
    const armed = screen.getByRole('button', { name: 'Confirm always allow?' })
    expect(armed).toBe(button)
    expect(armed).toHaveAttribute('data-armed', 'true')
    expect(screen.getByTestId('permission-confirm-hint')).toBeInTheDocument()

    fireEvent.click(armed)
    fireEvent.click(armed)
    await waitFor(() => expect(respondSpy).toHaveBeenCalledWith('agent-1', 'req-always', 'always'))
    expect(respondSpy).toHaveBeenCalledTimes(1)
  })

  it('resets the inline confirmation when the request ticket changes', async () => {
    const options: PermissionOption[] = [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' }
    ]
    const first = permission('req-1', commandCall('ls -la'), options)
    const second = permission('req-2', commandCall('ls -la'), options)
    mount(first)
    mount(second)
    const { rerender } = render(<PermissionPrompt permission={first} />)

    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }))
    expect(screen.getByRole('button', { name: 'Confirm always allow?' })).toBeTruthy()
    expect(respondSpy).not.toHaveBeenCalled()

    rerender(<PermissionPrompt permission={second} />)
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy()
    expect(screen.queryByTestId('permission-confirm-hint')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }))
    expect(respondSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm always allow?' }))
    await waitFor(() => expect(respondSpy).toHaveBeenCalledWith('agent-1', 'req-2', 'always'))
  })

  it('resets the inline confirmation when the payload changes under the same ticket', async () => {
    const options: PermissionOption[] = [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' }
    ]
    const first = permission('req-1', commandCall('ls -la'), options)
    const second = permission('req-1', commandCall('cat secrets.txt'), options)
    mount(first)
    const { rerender } = render(<PermissionPrompt permission={first} />)

    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }))
    expect(screen.getByRole('button', { name: 'Confirm always allow?' })).toBeTruthy()

    rerender(<PermissionPrompt permission={second} />)
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy()
    expect(screen.getByTestId('permission-command-text')).toHaveTextContent('cat secrets.txt')
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }))
    expect(respondSpy).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm always allow?' }))
    await waitFor(() => expect(respondSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'always'))
  })

  it('collapses only a plain risk-free command longer than three lines', () => {
    const command = 'echo "line1\nline2\nline3\nline4"'
    render(<PermissionPrompt permission={permission('req-long', commandCall(command))} />)

    const toggle = screen.getByRole('button', {
      name: 'Expand all (total 4 lines)'
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('permission-command-text')).toHaveTextContent('line3')
    expect(screen.getByTestId('permission-command-text')).not.toHaveTextContent('line4')

    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByTestId('permission-command-text')).toHaveTextContent('line4')
  })

  it('answers an ordinary short read-only command once and preserves punctuation in display and copy', async () => {
    const raw = 'ls -la.'
    const perm = permission('req-short', commandCall(raw))
    mount(perm)
    render(<PermissionPrompt permission={perm} />)

    expect(screen.getByText('Read-only')).toBeTruthy()
    expect(screen.getByTestId('permission-command-text').textContent).toBe(raw)
    fireEvent.click(screen.getByRole('button', { name: 'Copy original command' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(raw))

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await waitFor(() =>
      expect(respondSpy).toHaveBeenCalledWith('agent-1', 'req-short', 'allow-once')
    )
    expect(respondSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps trailing dot arguments such as git add . and cp foo . verbatim in display and copy', async () => {
    for (const raw of ['git add .', 'cp foo .']) {
      const perm = permission(`req-dot-${raw.replace(/\s+/g, '-')}`, commandCall(raw))
      mount(perm)
      const { unmount } = render(<PermissionPrompt permission={perm} />)

      expect(screen.getByTestId('permission-command-text').textContent).toBe(raw)
      fireEvent.click(screen.getByRole('button', { name: 'Copy original command' }))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(raw))
      unmount()
    }
  })

  it('translates the full card in zh-CN and switches back reactively', () => {
    useAppSettingsStore.getState().updateSetting('language', 'zh-CN')
    const perm = permission('req-zh', commandCall('ls -la'), [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      {
        optionId: 'always',
        name: 'Always allow for this project',
        kind: 'allow_always'
      },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
    ])
    render(<PermissionPrompt permission={perm} />)

    expect(screen.getByRole('heading', { name: /请求执行终端命令/ })).toBeTruthy()
    expect(screen.getByText('只读')).toBeTruthy()
    expect(screen.getByRole('button', { name: '仅允许本次' })).toHaveClass('bg-primary-fill')
    expect(screen.getByRole('button', { name: '始终允许' })).not.toHaveClass('bg-primary-fill')
    expect(screen.getByText('原命令')).toBeTruthy()
    expect(screen.getByRole('button', { name: '复制原命令' })).toBeTruthy()
    expect(screen.getByTestId('permission-scope-unknown')).toHaveTextContent(
      '放行范围和有效期未提供'
    )
    expect(screen.getByText('请选择一项以继续。')).toHaveClass('text-xs')

    act(() => {
      useAppSettingsStore.getState().updateSetting('language', 'en')
    })
    expect(
      screen.getByRole('heading', {
        name: /Request to run a terminal command/
      })
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy original command' })).toBeTruthy()
  })

  it('keeps embedded and standalone panel styling', () => {
    const perm = permission('req-style', commandCall('ls -la'))
    const { rerender } = render(<PermissionPrompt permission={perm} embedded={false} />)
    expect(screen.getByTestId('permission-prompt')).toHaveClass('rounded-2xl')
    expect(screen.getByTestId('permission-prompt')).not.toHaveClass('rounded-t-[15px]')

    rerender(<PermissionPrompt permission={perm} embedded />)
    expect(screen.getByTestId('permission-prompt')).toHaveClass('rounded-t-[15px]')
  })

  it('keeps the mobile 400ms activation guard', async () => {
    mobileRef.current = true
    vi.useFakeTimers()
    const perm = permission('req-mobile', commandCall('ls -la'))
    mount(perm)
    render(<PermissionPrompt permission={perm} />)

    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    expect(respondSpy).not.toHaveBeenCalled()
    expect(logFrontendError).toHaveBeenCalledTimes(1)

    act(() => {
      vi.advanceTimersByTime(400)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(respondSpy).toHaveBeenCalledWith('agent-1', 'req-mobile', 'allow-once')
  })

  it('treats an execute request without a real command as unreadable high risk', () => {
    render(
      <PermissionPrompt
        permission={permission('req-missing', {
          toolCallId: 'tc-1',
          title: 'npm test',
          kind: 'execute'
        })}
      />
    )
    expect(screen.getByTestId('permission-command-missing')).toHaveTextContent(
      'Treat it as high risk'
    )
    expect(screen.getByText('High-risk operation')).toBeTruthy()
    expect(screen.queryByText('Read-only')).toBeNull()
  })
})
