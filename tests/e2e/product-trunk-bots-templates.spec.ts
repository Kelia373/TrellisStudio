import { expect, test } from 'playwright/test'
import {
  createPoolApi,
  deleteApiProviderApi,
  deleteBotApi,
  deletePoolApi,
  ensureSidebarTab,
  listBotsApi,
  seedApiProvider,
  toolStripButton,
  uniqueName
} from './product-trunk-helpers'
import { openWorkspace } from './ui'

/**
 * 产品主干路径 2 — 建 Bot 与从模板创建.
 *
 * Uses the Bots sidebar `+` menu for both entry points: a blank bot whose
 * routing picker/summary only ever shows 自动路由 or the custom pool name (never
 * a vendor/model name), and a template bot created from the categorized
 * template picker whose empty workspace shows the starter prompt and seeds the
 * composer when clicked.
 */

test.setTimeout(180_000)

const FORBIDDEN_VENDOR_OR_MODEL = /Claude|Anthropic|OpenAI|\bGPT\b|Gemini|Opus|Sonnet/i

test('主干路径 2：Bots + 菜单新建与模板创建，路由命名合规，模板首发示范指令可点击', async ({
  page,
  request
}) => {
  const providerName = uniqueName('Trunk Account')
  const provider = await seedApiProvider(request, { name: providerName, models: ['fast-model'] })
  const poolName = uniqueName('Stable Route Pool')
  const pool = await createPoolApi(request, {
    name: poolName,
    slots: [
      {
        accountId: `provider:${provider.id}`,
        agentId: provider.agentId,
        modelId: 'fast-model'
      }
    ]
  })

  await openWorkspace(page)
  await ensureSidebarTab(page, 'bots')
  await expect(page.getByTestId('bots-new-menu')).toBeVisible()

  // --- Blank bot from the Bots `+` menu -----------------------------------
  await page.getByTestId('bots-new-menu').click()
  await page.getByTestId('bots-new-bot').click()
  const dialog = page.getByTestId('create-bot-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('create-bot-mode-blank')).toHaveAttribute('aria-selected', 'true')

  // Routing policy dropdown: only 自动路由 / custom pool names, no vendor/model.
  await page.getByTestId('bot-routing-select').click()
  await expect(page.getByRole('option', { name: '自动路由', exact: true })).toBeVisible()
  const poolOption = page.getByRole('option', { name: new RegExp(poolName) })
  await expect(poolOption).toBeVisible()
  const optionTexts = (await page.getByRole('option').allInnerTexts()).join('\n')
  expect(optionTexts).not.toContain(providerName)
  expect(optionTexts).not.toContain('fast-model')
  expect(optionTexts).not.toMatch(FORBIDDEN_VENDOR_OR_MODEL)
  await poolOption.click()

  const routingPicker = page.getByTestId('bot-routing-picker')
  await expect(page.getByTestId('bot-routing-select')).toContainText(poolName)
  await expect(page.getByTestId('bot-routing-pool-note')).toBeVisible()
  const pickerText = await routingPicker.innerText()
  expect(pickerText).not.toContain(providerName)
  expect(pickerText).not.toContain('fast-model')
  expect(pickerText).not.toMatch(FORBIDDEN_VENDOR_OR_MODEL)

  const blankBotName = uniqueName('Trunk Blank Bot')
  await page.getByTestId('create-bot-name').fill(blankBotName)
  await page.getByTestId('create-bot-submit').click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: blankBotName })).toBeVisible({
    timeout: 30_000
  })
  const blankBot = (await listBotsApi(request)).find((item) => item.name === blankBotName)
  if (!blankBot) throw new Error('blank bot was not persisted')
  const blankWelcome = page.getByTestId(`bot-welcome-${blankBot.slug}`)
  await expect(blankWelcome).toContainText(blankBotName)

  // The blank bot's home summary shows only the pool name; no model/vendor text.
  await toolStripButton(page, 'Settings').click()
  await expect(page.getByTestId('bot-settings-panel')).toBeVisible()
  const agentRow = page.getByTestId('bot-settings-row-agent')
  await expect(agentRow).toContainText(poolName)
  const agentSummaryText = await agentRow.innerText()
  expect(agentSummaryText).not.toContain(providerName)
  expect(agentSummaryText).not.toContain('fast-model')
  expect(agentSummaryText).not.toMatch(FORBIDDEN_VENDOR_OR_MODEL)
  await expect(blankWelcome.getByTestId('bot-starter-prompt')).toHaveCount(0)

  // Close the right panel (settings root toggles closed on the second click).
  await toolStripButton(page, 'Settings').click()
  await expect(page.getByTestId('right-panel')).toHaveCount(0)

  // --- Template bot from the Bots `+` menu --------------------------------
  await page.getByTestId('bots-new-menu').click()
  await page.getByTestId('bots-new-from-template').click()
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('create-bot-mode-template')).toHaveAttribute(
    'aria-selected',
    'true'
  )
  const picker = page.getByTestId('bot-template-picker')
  await expect(picker).toBeVisible()
  // Categorized picker: both Engineering and General groups are rendered.
  await expect(picker.locator('section')).toHaveCount(2)
  await expect(picker.getByTestId('bot-template-architect')).toBeVisible()
  await expect(picker.getByTestId('bot-template-tech-writer')).toBeVisible()
  await expect(picker.locator('section').first()).toContainText(/Engineering|研发协作/)

  await picker.getByTestId('bot-template-architect').click()
  await expect(picker.getByTestId('bot-template-architect')).toHaveAttribute('aria-pressed', 'true')
  const templateBotName = await page.getByTestId('create-bot-name').inputValue()
  expect(templateBotName.trim().length).toBeGreaterThan(0)
  await expect(page.locator('#create-bot-soul')).not.toHaveValue('')

  await page.getByTestId('create-bot-submit').click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: templateBotName })).toBeVisible({
    timeout: 30_000
  })
  const templateBot = (await listBotsApi(request)).find(
    (item) => item.name === templateBotName && item.slug !== blankBot.slug
  )
  if (!templateBot) throw new Error('template bot was not persisted')
  const templateWelcome = page.getByTestId(`bot-welcome-${templateBot.slug}`)
  await expect(templateWelcome).toBeVisible()

  // Template bot's empty session shows the starter prompt; clicking it fills
  // the launcher composer with that template's prompt.
  const starter = templateWelcome.getByTestId('bot-starter-prompt')
  await expect(starter).toBeVisible()
  await expect(starter).toContainText('AGENTS.md')
  await starter.click()
  const launcherComposer = templateWelcome
    .locator('[data-composer-editor="true"][aria-label="Agent prompt"]')
    .first()
  await expect(launcherComposer).toHaveAttribute('contenteditable', 'true')
  await expect(launcherComposer).toContainText('AGENTS.md')

  // Keep the seeded pool referenced (it is what the picker selected above).
  expect(pool.name).toBe(poolName)

  // Leave no fixture behind on the shared suite server.
  await deleteBotApi(request, blankBot.slug)
  await deleteBotApi(request, templateBot.slug)
  await deletePoolApi(request, pool.id)
  await deleteApiProviderApi(request, provider.id)
})
