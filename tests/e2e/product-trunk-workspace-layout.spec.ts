import { expect, test } from 'playwright/test'
import {
  createBotApi,
  deleteBotApi,
  ensureSidebarTab,
  toolStripButton,
  uniqueName
} from './product-trunk-helpers'
import { openRightPanelView, openWorkspace, selectProject } from './ui'

/**
 * 产品主干路径 4 — 核心工作区与侧栏切换.
 *
 * Project workspace (Explorer + Changes on the right tool strip) and Bot
 * workspace (Explorer + Items + Settings) switch through the Rail's
 * Projects/Bots tabs; inside Bot Settings a level-2 subpage returns to the
 * root when the right-side Settings icon is clicked again instead of closing,
 * and a second click collapses the panel. Layout state (per-workspace panel
 * visibility, active view, and the reset root page) survives reload and
 * workspace switches.
 */

test.setTimeout(240_000)

test('主干路径 4：Projects/Bots 工作区与右侧工具条切换，Bot 设置回主页/收起与刷新切换布局一致', async ({
  page,
  request
}) => {
  const botName = uniqueName('Trunk Layout Bot')
  const bot = await createBotApi(request, { name: botName, templateId: null })
  try {
    await openWorkspace(page)
    await ensureSidebarTab(page, 'projects')
    await selectProject(page, 'proj-w')

    // Project workspace right toolbar: Explorer (file tree) then Changes.
    await openRightPanelView(page, 'Explorer')
    const rightPanel = page.getByTestId('right-panel')
    await expect(rightPanel).toBeVisible()
    await expect(rightPanel.locator('[data-view="explorer"]')).toBeVisible()
    await expect(page.locator('[data-path$="notes.txt"]').first()).toBeVisible({
      timeout: 15_000
    })

    await openRightPanelView(page, 'Changes')
    await expect(rightPanel).toBeVisible()
    await expect(rightPanel.locator('[data-view="changes"]')).toBeVisible()
    await expect(rightPanel).toContainText('notes.txt')
    await expect(toolStripButton(page, 'Changes')).toHaveAttribute('aria-pressed', 'true')

    // Switch to the Bot workspace through the Bots sidebar tab.
    await ensureSidebarTab(page, 'bots')
    const botRow = page.getByRole('button', { name: `Open ${botName}` })
    await expect(botRow).toBeVisible({ timeout: 15_000 })
    await botRow.click()
    await expect(botRow).toHaveAttribute('aria-current', 'page')
    await expect(page.locator('[data-testid^="bot-welcome-"]')).toBeVisible()

    // Bot workspace right toolbar: Explorer, Items, Settings.
    await openRightPanelView(page, 'Explorer')
    await expect(rightPanel).toBeVisible()
    await expect(rightPanel.locator('[data-view="explorer"]')).toBeVisible()

    await toolStripButton(page, 'Items').click()
    await expect(toolStripButton(page, 'Items')).toHaveAttribute('aria-pressed', 'true')
    await expect(rightPanel.getByTestId('bot-home-panel')).toBeVisible()

    await toolStripButton(page, 'Settings').click()
    await expect(toolStripButton(page, 'Settings')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('bot-settings-panel')).toBeVisible()
    await expect(page.getByTestId('bot-settings-home-list')).toBeVisible()

    // Drill into a level-2 subpage.
    await page.getByTestId('bot-settings-row-general').click()
    await expect(page.getByTestId('bot-settings-subpage-general')).toBeVisible()
    await expect(page.getByTestId('bot-settings-subpage-header')).toBeVisible()
    await expect(page.getByTestId('bot-settings-home-list')).toHaveCount(0)

    // First strip Settings click while on a subpage: back to the root list,
    // panel stays open (does not collapse).
    await toolStripButton(page, 'Settings').click()
    await expect(page.getByTestId('bot-settings-home-list')).toBeVisible()
    await expect(page.getByTestId('bot-settings-subpage-general')).toHaveCount(0)
    await expect(page.getByTestId('right-panel')).toBeVisible()
    await expect(toolStripButton(page, 'Settings')).toHaveAttribute('aria-pressed', 'true')

    // Second click at root: panel collapses.
    await toolStripButton(page, 'Settings').click()
    await expect(page.getByTestId('right-panel')).toHaveCount(0)
    await expect(toolStripButton(page, 'Settings')).toHaveAttribute('aria-pressed', 'false')

    // Let the debounced shell-layout write reach the host before reloading.
    await page.waitForTimeout(1_500)
    await page.reload()
    await page.getByTestId('shell-rail').waitFor({ state: 'visible' })

    // After reload: still in the Bot workspace (or return to it), panel stays
    // collapsed, and reopening Settings lands on the level-1 root.
    const reloadedBotRow = page.getByRole('button', { name: `Open ${botName}` })
    await expect(reloadedBotRow).toBeVisible({ timeout: 30_000 })
    if ((await reloadedBotRow.getAttribute('aria-current')) !== 'page') {
      await reloadedBotRow.click()
    }
    await expect(reloadedBotRow).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('right-panel')).toHaveCount(0)
    await expect(toolStripButton(page, 'Settings')).toHaveAttribute('aria-pressed', 'false')

    await toolStripButton(page, 'Settings').click()
    await expect(page.getByTestId('bot-settings-panel')).toBeVisible()
    await expect(page.getByTestId('bot-settings-home-list')).toBeVisible()
    await expect(page.getByTestId('bot-settings-subpage-general')).toHaveCount(0)

    // Switching back to the Project restores its remembered Changes view.
    await ensureSidebarTab(page, 'projects')
    await selectProject(page, 'proj-w')
    await expect(page.getByTestId('right-panel')).toBeVisible()
    await expect(toolStripButton(page, 'Changes')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('right-panel')).toContainText('notes.txt')

    // Switching back to the Bot restores its open Settings panel at root.
    await ensureSidebarTab(page, 'bots')
    const botRowAgain = page.getByRole('button', { name: `Open ${botName}` })
    if ((await botRowAgain.getAttribute('aria-current')) !== 'page') {
      await botRowAgain.click()
    }
    await expect(botRowAgain).toHaveAttribute('aria-current', 'page')
    await expect(page.getByTestId('right-panel')).toBeVisible()
    await expect(page.getByTestId('bot-settings-panel')).toBeVisible()
    await expect(page.getByTestId('bot-settings-home-list')).toBeVisible()
    await expect(toolStripButton(page, 'Settings')).toHaveAttribute('aria-pressed', 'true')
  } finally {
    await deleteBotApi(request, bot.slug)
  }
})
