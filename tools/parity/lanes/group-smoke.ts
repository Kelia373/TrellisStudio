import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { addProject, pickPort, serverFetch, startTestServer } from '../server'

// Use the built web client and a disposable local server. No provider or paid turn is needed.
const server = await startTestServer({
  port: await pickPort(),
  token: randomUUID(),
  stateDir: path.join(tmpdir(), `trellis-group-${randomUUID()}`)
})
try {
  await addProject(server, {
    id: 'demo',
    name: 'Demo',
    path: path.join(server.stateDir, 'demo'),
    color: '#5599ee'
  })
  // A paused member gives the composer a real recipient without starting a
  // paid model turn; the recipient/preview guard blocks a memberless group.
  const botReply = await serverFetch(server, '/bots', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Draft bot',
      enabled: false,
      engineBinding: { kind: 'acp', agentId: null, providerId: null, model: null }
    })
  })
  const botBody = await botReply.json()
  if (!botBody.data?.slug) throw new Error(botBody.code ?? 'Bot creation failed')
  const reply = await serverFetch(server, '/bots/groups', {
    method: 'POST',
    body: JSON.stringify({
      name: 'Review crew',
      botSlugs: [botBody.data.slug],
      projectIds: []
    })
  })
  const body = await reply.json()
  if (!body.data?.id) throw new Error(body.code ?? 'Group creation failed')
  const browser = await chromium.launch({ channel: process.env.TRELLIS_BROWSER_CHANNEL })
  try {
    const page = await browser.newPage()
    const errors: Error[] = []
    page.on('pageerror', (error) => errors.push(error))
    await page.addInitScript((token) => {
      localStorage.setItem('termul.webAuthToken', token)
      localStorage.setItem('termul.deviceId', 'group-smoke')
      localStorage.setItem('termul.renameNotice', 'dismissed')
    }, server.token)
    await page.goto(server.baseUrl)
    const item = page.getByTestId(`group-item-${body.data.id}`)
    await item.click()
    const input = page.getByTestId('group-chat-input')
    const message = `Review ${randomUUID()} @${botBody.data.slug}`
    await input.fill(message)
    await input.press('Enter')
    const sent = page.getByText(message, { exact: true })
    await sent.waitFor()
    await page.reload()
    await item.click()
    await sent.waitFor()
    if ((await sent.count()) !== 1) throw new Error('Message missing or duplicated after reload')
    if (errors.length) throw errors[0]
    console.log('Group message visible once after reload, no page errors')
  } finally {
    await browser.close()
  }
} finally {
  await server.stop()
}
