import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockInvoke, mockIsPermissionGranted, mockRequestPermission, mockLog } = vi.hoisted(() => ({
  mockInvoke: vi.fn(async () => undefined),
  mockIsPermissionGranted: vi.fn(async () => true),
  mockRequestPermission: vi.fn(async () => 'granted'),
  mockLog: vi.fn()
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }))
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: mockIsPermissionGranted,
  requestPermission: mockRequestPermission
}))
vi.mock('../platform', () => ({ isWindows: false }))
vi.mock('../tauri-runtime', () => ({ isTauriContext: () => true }))
vi.mock('../log-api', () => ({ logFrontendError: (...args: unknown[]) => mockLog(...args) }))

import {
  _resetNotificationPermissionForTesting,
  initNotificationPermissions,
  sendDesktopNotification
} from '../tauri-notification-api'

describe('sendDesktopNotification on non-Windows desktop', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    _resetNotificationPermissionForTesting()
    mockInvoke.mockResolvedValue(undefined)
    mockIsPermissionGranted.mockResolvedValue(true)
  })

  it('omits the Windows target and keeps the legacy focus-only invoke', async () => {
    await initNotificationPermissions()
    const onClick = vi.fn()

    await sendDesktopNotification('Project', 'term — idle', {
      target: { kind: 'terminal', terminalId: 'term-1' },
      onClick
    })

    expect(mockInvoke).toHaveBeenCalledWith('notification_show', {
      title: 'Project',
      body: 'term — idle'
    })
    expect(onClick).not.toHaveBeenCalled()
  })
})
