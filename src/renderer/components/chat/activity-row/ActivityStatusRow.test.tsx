import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ActivityStatusMark, ActivityStatusRow } from './ActivityStatusRow'
import type { ActivityRowModel, ActivityStatus } from './activity-row.types'

vi.mock('framer-motion', async () => {
  const actual = await vi.importActual<typeof import('framer-motion')>('framer-motion')
  return {
    ...actual,
    useReducedMotion: () => true
  }
})

const BASE: ActivityRowModel = {
  id: 'row-1',
  kind: 'dispatch',
  status: 'queued',
  verb: '已询问',
  subject: '开发Bot',
  summary: '检查构建结果',
  meta: '12s',
  detail: {
    body: '详情正文',
    error: '失败原因',
    metaLines: ['Mail ID: mail-secret']
  }
}

describe('ActivityStatusRow', () => {
  it.each<ActivityStatus>([
    'queued',
    'running',
    'done',
    'needs_attention',
    'failed'
  ])('renders the %s semantic status mark', (status) => {
    const { container } = render(
      <ActivityStatusRow model={{ ...BASE, status, verb: `verb-${status}` }} />
    )
    const row = container.querySelector('[data-activity-row]')
    expect(row).toHaveAttribute('data-status', status)
    const mark = container.querySelector(`[data-status-mark="${status}"]`)
    expect(mark).toBeTruthy()
    if (status === 'running') {
      expect(mark).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
      expect(mark).not.toHaveClass('text-primary')
      const spinner = mark?.querySelector('svg[data-running-spinner]')
      expect(spinner).toBeTruthy()
      expect(spinner).toHaveClass('animate-spin', 'motion-reduce:animate-none')
      expect(spinner).toHaveAttribute('data-motion-reduced', 'true')
    } else {
      expect(mark).toHaveClass(
        status === 'done'
          ? 'text-success'
          : status === 'failed'
            ? 'text-destructive'
            : status === 'needs_attention'
              ? 'text-warning'
              : 'text-muted-foreground'
      )
      if (status === 'done' || status === 'failed') {
        expect(mark?.querySelector('svg')).toBeTruthy()
      } else {
        expect(mark?.querySelector('span.rounded-full')).toBeTruthy()
      }
    }
  })

  it('renders kind-specific icons for all five kinds', () => {
    for (const kind of ['dispatch', 'subagent', 'memory', 'item', 'automation'] as const) {
      const { container, unmount } = render(
        <ActivityStatusRow model={{ ...BASE, id: `row-${kind}`, kind }} />
      )
      expect(container.querySelector('[data-activity-row]')).toHaveAttribute('data-kind', kind)
      expect(container.querySelector('[data-termul-icon]')).toBeTruthy()
      unmount()
    }
  })

  it('renders one compact row and hides detail/meta until expanded', async () => {
    render(<ActivityStatusRow model={BASE} />)
    const row = screen.getByTestId('activity-row-row-1')

    expect(row).toHaveTextContent('已询问')
    expect(row).toHaveTextContent('开发Bot')
    expect(row).toHaveTextContent('· 检查构建结果')
    expect(screen.getByText('12s')).toHaveClass('tabular-nums')
    const summary = row.querySelector('.truncate')
    expect(summary).toHaveClass('min-w-0')
    expect(summary).toHaveTextContent('检查构建结果')
    expect(row).not.toHaveTextContent('Mail ID')
    expect(screen.queryByText('详情正文')).toBeNull()

    const trigger = screen.getByRole('button', { name: /已询问/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(trigger)

    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('详情正文')).toBeInTheDocument()
    expect(screen.getByTestId('activity-row-error')).toHaveTextContent('失败原因')
    expect(screen.getByTestId('activity-row-debug')).toHaveTextContent('Mail ID: mail-secret')

    fireEvent.click(trigger)
    await waitFor(() => expect(screen.queryByText('详情正文')).toBeNull())
  })

  it('runs the single lightweight action without opening the drawer', () => {
    const onClick = vi.fn()
    render(<ActivityStatusRow model={{ ...BASE, action: { label: '查看对话', onClick } }} />)
    fireEvent.click(screen.getByRole('button', { name: '查看对话' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('详情正文')).toBeNull()
  })

  it('updates from queued → running → done → failed in place', () => {
    const { container, rerender } = render(
      <ActivityStatusRow model={{ ...BASE, status: 'queued', verb: '已排队' }} />
    )
    const row = (): Element | null => container.querySelector('[data-activity-row]')
    expect(row()).toHaveAttribute('data-status', 'queued')

    rerender(<ActivityStatusRow model={{ ...BASE, status: 'running', verb: '已询问' }} />)
    expect(row()).toHaveAttribute('data-status', 'running')
    expect(
      row()?.querySelector('[data-status-mark="running"] svg[data-running-spinner]')
    ).toBeTruthy()

    rerender(<ActivityStatusRow model={{ ...BASE, status: 'done', verb: '已回复' }} />)
    expect(row()).toHaveAttribute('data-status', 'done')

    rerender(<ActivityStatusRow model={{ ...BASE, status: 'failed', verb: '派发失败' }} />)
    expect(row()).toHaveAttribute('data-status', 'failed')
  })

  it('shares the theme-independent yellow running spinner mark for sidebar-scale working indicators', () => {
    render(
      <ActivityStatusMark status="running" size={12} decorative={false} label="Dev is working" />
    )
    const status = screen.getByRole('status', { name: 'Dev is working' })
    expect(status).toBeInTheDocument()
    expect(status).toHaveClass('text-yellow-600', 'dark:text-yellow-400')
    expect(status).not.toHaveClass('text-primary')
    const spinner = status.querySelector('svg[data-running-spinner]')
    expect(spinner).toBeTruthy()
    expect(spinner).toHaveClass('animate-spin', 'motion-reduce:animate-none')
  })
})
