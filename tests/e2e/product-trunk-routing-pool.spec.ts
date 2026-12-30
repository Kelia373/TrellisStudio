import { expect, test } from 'playwright/test'
import {
  deleteApiProviderApi,
  deletePoolApi,
  listPoolsApi,
  openRoutingPoolSettings,
  seedApiProvider,
  uniqueName
} from './product-trunk-helpers'
import { openWorkspace } from './ui'

/**
 * 产品主干路径 1 — 基础配置与路由池管理.
 *
 * Through the real renderer + troupe-server: open global settings, create a
 * custom routing pool, add two priority slots, reorder them, toggle
 * confirm-before-switch and enable/disable, then prove the configuration
 * survives a full page reload and stays readable in the host API. The built-in
 * 自动路由 pool stays read-only and undeletable.
 */

test.setTimeout(180_000)

test('主干路径 1：路由池新建、槽位排序、切前确认与启停持久化，内置自动路由只读', async ({
  page,
  request
}) => {
  const providerName = uniqueName('Trunk Provider')
  const fastModel = 'fast-model'
  const steadyModel = 'steady-model'
  const provider = await seedApiProvider(request, {
    name: providerName,
    models: [fastModel, steadyModel]
  })
  const poolName = uniqueName('Trunk Pool')

  await openWorkspace(page)
  await openRoutingPoolSettings(page)

  // Built-in 自动路由: present, read-only, no rename/delete affordance.
  const autoCard = page.getByTestId('pool-card-auto')
  await expect(autoCard).toBeVisible()
  await expect(autoCard).toContainText('自动路由')
  await expect(autoCard).toContainText('默认策略，不可删除或改名')
  await expect(autoCard.getByRole('button', { name: /删除路由池|重命名/ })).toHaveCount(0)

  // Create a custom pool.
  await page.getByTestId('pool-new').click()
  await expect(page.getByTestId('pool-editor')).toBeVisible()
  await page.locator('#pool-create-name').fill(poolName)
  await page.getByTestId('pool-editor-save').click()

  const poolCard = page.locator('[data-testid^="pool-card-"]').filter({ hasText: poolName })
  await expect(poolCard).toBeVisible()
  const cardTestId = await poolCard.getAttribute('data-testid')
  if (!cardTestId) throw new Error('created pool card has no data-testid')
  const poolId = cardTestId.slice('pool-card-'.length)

  const addSlot = async (modelId: string): Promise<void> => {
    await page.getByTestId(`pool-add-slot-${poolId}`).click()
    const dialog = page.getByTestId('slot-editor-dialog')
    await expect(dialog).toBeVisible()
    await page.getByTestId('slot-dialog-account').click()
    await page.getByRole('option', { name: providerName, exact: true }).click()
    await expect(page.getByTestId('slot-dialog-account')).toContainText(providerName)
    if (modelId !== fastModel) {
      await page.getByTestId('slot-dialog-model').click()
      await page.getByRole('option', { name: modelId, exact: true }).click()
      await expect(page.getByTestId('slot-dialog-model')).toContainText(modelId)
    } else {
      await expect(page.getByTestId('slot-dialog-model')).toContainText(fastModel)
    }
    await page.getByTestId('slot-dialog-save').click()
    await expect(dialog).toBeHidden()
  }

  // Two slots in priority order: fast, steady.
  await addSlot(fastModel)
  await expect(page.getByTestId(`pool-slot-row-${poolId}-0`)).toContainText(fastModel)
  await addSlot(steadyModel)
  await expect(page.getByTestId(`pool-slot-row-${poolId}-1`)).toContainText(steadyModel)

  // Reorder via the row menu: move slot 1 down so steady becomes primary.
  const firstRow = page.getByTestId(`pool-slot-row-${poolId}-0`)
  await firstRow.getByRole('button', { name: '槽位 1 操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '下移', exact: true }).click()
  await expect(page.getByTestId(`pool-slot-row-${poolId}-0`)).toContainText(steadyModel)
  await expect(page.getByTestId(`pool-slot-row-${poolId}-1`)).toContainText(fastModel)

  // Toggle confirm-before-switch on slot 1, and disable slot 1.
  const confirmToggle = page.getByTestId(`pool-slot-confirm-${poolId}-0`)
  await expect(confirmToggle).toHaveAttribute('aria-pressed', 'false')
  await confirmToggle.click()
  await expect(confirmToggle).toHaveAttribute('aria-pressed', 'true')

  const reorderedFirstRow = page.getByTestId(`pool-slot-row-${poolId}-0`)
  const enableSwitch = reorderedFirstRow.getByRole('switch', { name: '槽位 1 启用' })
  await expect(enableSwitch).toHaveAttribute('data-state', 'checked')
  await enableSwitch.click()
  await expect(enableSwitch).toHaveAttribute('data-state', 'unchecked')

  // Durable host state matches the UI before reload.
  await expect
    .poll(async () => {
      const pools = await listPoolsApi(request)
      const pool = pools.find((item) => item.id === poolId)
      if (!pool) return null
      return {
        order: pool.entries.map((entry) => entry.modelId),
        requireConfirm: pool.entries[0]?.requireConfirm,
        enabled: pool.entries[0]?.enabled,
        name: pool.name
      }
    })
    .toEqual({
      order: [steadyModel, fastModel],
      requireConfirm: true,
      enabled: false,
      name: poolName
    })

  // Full reload: reopen Settings → 路由池 and confirm everything persisted.
  await page.reload()
  await openWorkspace(page)
  await openRoutingPoolSettings(page)

  await expect(page.getByTestId('pool-card-auto')).toBeVisible()
  const reloadedCard = page.locator(`[data-testid="pool-card-${poolId}"]`)
  await expect(reloadedCard).toBeVisible()
  await expect(reloadedCard).toContainText(poolName)
  await expect(page.getByTestId(`pool-slot-row-${poolId}-0`)).toContainText(steadyModel)
  await expect(page.getByTestId(`pool-slot-row-${poolId}-1`)).toContainText(fastModel)
  await expect(page.getByTestId(`pool-slot-confirm-${poolId}-0`)).toHaveAttribute(
    'aria-pressed',
    'true'
  )
  await expect(
    page.getByTestId(`pool-slot-row-${poolId}-0`).getByRole('switch', { name: '槽位 1 启用' })
  ).toHaveAttribute('data-state', 'unchecked')
  await expect(
    page.getByTestId(`pool-slot-row-${poolId}-1`).getByRole('switch', { name: '槽位 2 启用' })
  ).toHaveAttribute('data-state', 'checked')

  // Leave no fixture behind on the shared suite server.
  await deletePoolApi(request, poolId)
  await deleteApiProviderApi(request, provider.id)
})
