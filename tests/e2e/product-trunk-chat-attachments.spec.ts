import { expect, test } from 'playwright/test'
import {
  createProjectWithFiles,
  dragExplorerFileToComposer,
  removeProjectFixture,
  sendPromptInVisibleComposer,
  visibleChatComposer,
  visibleChatComposerEditor,
  visibleModelSelectorTrigger
} from './product-trunk-helpers'
import { launchChat, openRightPanelView, openWorkspace, selectProject } from './ui'

/**
 * 产品主干路径 3 — 多面板对话、会话右下角切换与附件交互.
 *
 * A real chat in a project whose path carries the fake agent's composer
 * fixture marker (advertised models + thinking levels): send a prompt, receive
 * the fake agent's streaming reply, switch the model from the composer's
 * bottom-right selector, continue the chat, then drag a project file (`report.pdf`)
 * from the Explorer onto the composer and send it with the next message.
 */

test.setTimeout(240_000)

function doneCount(text: string): number {
  return (text.match(/\[DONE after/g) ?? []).length
}

test('主干路径 3：流式对话、右下角模型热切续聊与 Explorer 拖入 PDF 附件随消息发出', async ({
  page,
  request
}) => {
  const fixture = await createProjectWithFiles(request, {
    prefix: 'trunk-chat-composer-row-e2e',
    files: {
      'report.pdf':
        '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
      'README.md': '# Trunk project\n'
    }
  })
  try {
    await openWorkspace(page)
    await selectProject(page, fixture.name)

    // 1. Send a real prompt and watch the fake agent stream + finish.
    const firstPrompt = '[DURATION:2] trunk first chat turn'
    await launchChat(page, firstPrompt)
    await expect(page.locator('body')).toContainText('chunk-1 ', { timeout: 20_000 })
    await expect
      .poll(async () => doneCount(await page.locator('body').innerText()), { timeout: 20_000 })
      .toBe(1)
    // Let the post-turn UI state settle before opening the model picker.
    await page.waitForTimeout(800)

    // 2. Switch the model from the composer's bottom-right model selector.
    const trigger = visibleModelSelectorTrigger(page)
    await expect(trigger).toBeVisible({ timeout: 20_000 })
    await trigger.click()
    const panel = page.getByTestId('agent-model-selector-panel')
    await expect(panel).toBeVisible()
    const sonnetRow = panel.locator('[data-selector-row][aria-label*="Sonnet 5.5"]').first()
    await expect(sonnetRow).toBeVisible()
    // The picker popover animates on open; dispatch the row's click directly.
    await sonnetRow.dispatchEvent('click')
    await expect(visibleModelSelectorTrigger(page)).toContainText('Sonnet 5.5', {
      timeout: 20_000
    })
    // A model pick keeps the picker open (so effort/Fast can be tuned next);
    // dismiss it with Escape before sending the next message.
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0, { timeout: 10_000 })

    // 3. Continue the same chat after the model switch.
    const secondPrompt = '[DURATION:1] trunk second turn after switch'
    await sendPromptInVisibleComposer(page, secondPrompt)
    await expect(
      page.locator('[data-chat-message-role="user"]').filter({ hasText: 'trunk second turn' })
    ).toBeVisible()
    await expect
      .poll(async () => doneCount(await page.locator('body').innerText()), { timeout: 20_000 })
      .toBe(2)

    // 4. Drag report.pdf from the Project Explorer into the composer: the
    // attachment pill appears, then sends with the next message.
    await openRightPanelView(page, 'Explorer')
    const fileRow = page.locator('[data-path$="report.pdf"]').first()
    await expect(fileRow).toBeVisible({ timeout: 15_000 })
    const composer = visibleChatComposer(page)
    await expect(composer).toBeVisible()
    await dragExplorerFileToComposer(page, fileRow, composer)

    // The staged pill carries the real filename; the preview group is visible.
    await expect(page.getByTestId('composer-attachments')).toBeVisible()
    await expect(
      page.locator('[data-testid="composer-attachment"][data-filename="report.pdf"]')
    ).toBeVisible()
    await expect(page.getByRole('button', { name: 'Remove report.pdf' })).toBeVisible()

    const thirdPrompt = '[DURATION:1] review the attached report'
    await sendPromptInVisibleComposer(page, thirdPrompt)
    await expect(
      page
        .locator('[data-chat-message-role="user"]')
        .filter({ hasText: 'review the attached report' })
    ).toBeVisible()
    const sentAttachment = page
      .locator('[data-testid="message-attachment"][data-filename="report.pdf"]')
      .first()
    await expect(sentAttachment).toBeVisible()
    await expect
      .poll(async () => doneCount(await page.locator('body').innerText()), { timeout: 20_000 })
      .toBe(3)

    // Composer is clear of the sent attachment and accepts follow-up input.
    await expect(
      page.locator('[data-testid="composer-attachment"][data-filename="report.pdf"]')
    ).toHaveCount(0)
    await expect(visibleChatComposerEditor(page)).toHaveAttribute('contenteditable', 'true')
  } finally {
    await removeProjectFixture(request, fixture)
  }
})
