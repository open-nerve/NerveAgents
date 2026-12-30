import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { CenterToWeb, Session, TimelineRecord } from '@nerveagents/protocol'

const root = fileURLToPath(new URL('../dist/browser/web/', import.meta.url))
const at = '2026-12-10T12:00:00.000Z'
const currentTurn = { id: 't', index: 1, status: 'running', startedAt: at, endedAt: null } as const
const group = { current: 'standard', choices: [{ value: 'standard', label: 'Standard' }] }
const session: Session = {
  id: 's',
  projectId: 'p',
  title: '阅读测试',
  agent: 'codex',
  createdAt: at,
  updatedAt: at,
  currentTurn,
  options: { model: group, effort: group, mode: group },
  chosenOptions: {},
}
function reply(id: number, text = '段落 ' + id): TimelineRecord {
  return { id, at, turnId: 't', messageId: 'm' + id, kind: 'agent_message', body: { text } }
}
const rows = (start: number) => Array.from({ length: 15 }, (_, i) => reply(start + i * 2))

// 用构建后的网页，控制推送和分页的先后。连中心的真实路径另见 journey。
async function open(
  page: Page,
  records: TimelineRecord[],
  older: TimelineRecord[] = [],
  delay?: Promise<void>,
) {
  const index = (await readFile(join(root, 'index.html'), 'utf8')).replace(
    '<head>',
    '<head><base href="/">',
  )
  await page.addInitScript(() => {
    localStorage.setItem('nerveagents:/:scope', '1')
    localStorage.setItem('nerveagents:/:language', 'zh')
    Object.defineProperty(navigator, 'clipboard', { value: undefined })
  })
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (url.origin !== 'http://reading.test') return route.abort()
    if (path === '/sessions/s') return route.fulfill({ contentType: 'text/html', body: index })
    if (/^\/assets\/[\w.-]+\.(js|css)$/.test(path)) return route.fulfill({ path: join(root, path) })
    if (path === '/api/me')
      return route.fulfill({ json: { serverVersion: '0.1.0', edgeVersion: '0.1.0' } })
    if (path === '/api/projects/p')
      return route.fulfill({ json: { id: 'p', name: 'Web', path: '/web', machineId: 'm' } })
    if (path === '/api/machines/m')
      return route.fulfill({
        json: {
          id: 'm',
          name: 'Linux',
          status: 'online',
          os: null,
          edgeVersion: null,
          agents: [],
          lastSeenAt: null,
        },
      })
    if (path === '/api/sessions/s') return route.fulfill({ json: session })
    if (path === '/api/sessions/s/records') {
      if (url.searchParams.get('before') === String(records[0]?.id))
        return route.fulfill({ json: { records: older, hasMore: false } })
      await delay
      return route.fulfill({ json: { records, hasMore: older.length > 0 } })
    }
    return route.abort()
  })
  let push!: (event: CenterToWeb) => void
  await page.routeWebSocket('**/api/ws', (socket) => {
    push = (event) => socket.send(JSON.stringify(event))
    socket.onMessage((raw) => {
      if (JSON.parse(String(raw)).type === 'subscribe') push({ type: 'subscribed', session })
    })
  })
  await page.goto('http://reading.test/sessions/s')
  const pane = page.getByRole('region', { name: '会话记录' })
  await expect(pane).toBeVisible()
  const offset = (id: number) =>
    pane
      .locator('[data-record-id="' + id + '"] > article')
      .evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          el.closest('[role="region"]')!.getBoundingClientRect().top,
      )
  const gap = () =>
    pane.evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))
  return { pane, offset, gap, push, latest: page.getByRole('button', { name: '回到最新消息' }) }
}

test('上翻补页、迟到的推送与新回复不移动正在看的正文', async ({ page }) => {
  const { pane, offset, push, latest, gap } = await open(page, rows(50), rows(10))
  await expect(pane.getByText('段落 78')).toBeVisible()
  await pane.focus()
  await page.keyboard.press('Home')
  await expect(latest).toBeVisible()
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBe(0)
  const original = await offset(50)
  await pane.getByRole('button', { name: '加载更早的记录' }).click()
  await expect(pane.getByText('段落 10')).toBeVisible()
  await expect.poll(() => offset(50), { timeout: 2000 }).toBeCloseTo(original, 0)
  for (const id of [45, 80]) push({ type: 'record', sessionId: 's', record: reply(id) })
  await expect(pane.getByText('段落 80')).toBeVisible()
  await expect.poll(() => offset(50), { timeout: 2000 }).toBeCloseTo(original, 0)
  await latest.click()
  await expect(pane).toBeFocused()
  await expect.poll(gap).toBe(0)
})

test('窗口变矮仍跟随最新消息，向上阅读时保留位置，能直接找到审批开头', async ({ page }) => {
  const { pane, gap, push, latest } = await open(page, rows(1))
  await expect(pane.getByText('段落 29')).toBeVisible()
  await expect.poll(gap).toBe(0)
  await page.setViewportSize({ width: 1280, height: 540 })
  await expect.poll(gap, { timeout: 2000 }).toBe(0)
  await pane.focus()
  await page.keyboard.press('Home')
  await expect(latest).toBeVisible()
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBe(0)
  push({ type: 'turn', sessionId: 's', turn: { ...currentTurn, status: 'awaiting_approval' } })
  push({
    type: 'record',
    sessionId: 's',
    record: {
      id: 40,
      kind: 'approval',
      turnId: 't',
      at,
      body: {
        approvalId: 'a',
        title: '检查改动',
        toolKind: 'read',
        detail: { command: 'check '.repeat(600) },
        state: { status: 'pending' },
        options: [{ kind: 'allow_once', optionId: 'once', label: 'Allow once' }],
      },
    },
  })
  const review = page.getByRole('button', { name: '查看待审批' })
  await expect(review).toBeVisible({ timeout: 2000 })
  await expect(pane.getByText('段落 1', { exact: true })).toBeInViewport()
  await review.click()
  await expect(pane.getByText('检查改动')).toBeInViewport()
  await expect(pane.locator('[data-pending]')).toBeFocused()
  await expect(pane.locator('.approval-options')).not.toBeInViewport()
  await latest.click()
  await expect.poll(gap).toBe(0)
})

test('首屏读取期间可读实时片段，整条落盘后只留一次', async ({ page }) => {
  let resume!: () => void
  const delay = new Promise<void>((resolve) => {
    resume = resolve
  })
  const { pane, push } = await open(page, [reply(1, '**正文**')], [], delay)
  try {
    push({
      type: 'live',
      sessionId: 's',
      turnId: 't',
      event: { kind: 'message_delta', messageId: 'm1', text: '**正文**', offset: 0 },
    })
    await expect(pane.getByText('**正文**')).toBeVisible({ timeout: 2000 })
    await expect(page.getByRole('textbox', { name: '消息' })).toBeDisabled()
  } finally {
    resume()
  }
  await expect(pane.getByText('正文', { exact: true })).toBeVisible()
  await expect(pane.getByText('**正文**')).toHaveCount(0)
})

test('窄屏保留完整文字，表格、代码只在各自区域滚动，禁用剪贴板仍可复制', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 })
  const code = '  ' + 'abcdefghij'.repeat(15)
  const source = [
    '- [x] **完成**',
    '',
    '|项目|一|二|三|',
    '|---|---|---|---|',
    '|a|b|c|d|',
    '',
    '```ts',
    code,
    '```',
    '',
    '- '.repeat(14) + '列表末尾',
    '',
    '> '.repeat(25) + '引用末尾',
  ].join('\n')
  const { pane } = await open(page, [reply(1, source)])
  await expect(pane.getByRole('checkbox')).toBeChecked()
  const wide = (el: { scrollWidth: number; clientWidth: number }) => el.scrollWidth > el.clientWidth
  expect(await pane.getByRole('group', { name: '回复中的表格' }).evaluate(wide)).toBe(true)
  const block = pane.locator('pre').first()
  expect(await block.evaluate(wide)).toBe(true)
  await pane.getByRole('button', { name: '代码自动换行' }).first().click()
  expect(await block.evaluate(wide)).toBe(false)
  await pane.getByRole('button', { name: '复制代码' }).first().click()
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveValue(code)
  await page.keyboard.press('Escape')
  expect(await pane.evaluate(wide)).toBe(false)
  expect(await page.locator('html').evaluate(wide)).toBe(false)
  await expect(page.getByText('可以先写下一条消息', { exact: false })).toBeVisible()
  await pane.getByRole('button', { name: '查看原文' }).click()
  expect(await pane.locator('.na-text > span').textContent()).toBe(source)
})

test('长审批从最后一组切回上一组时先看改动，不跳到批准按钮', async ({ page }) => {
  await page.setViewportSize({ width: 1050, height: 970 })
  const diffs = Array.from({ length: 13 }, (_, i) => ({
    path: 'docs/doc-' + (i + 1),
    oldText: null,
    newText: 'example',
  }))
  const { pane, gap } = await open(page, [
    {
      id: 1,
      kind: 'approval',
      turnId: 't',
      at,
      body: {
        approvalId: 'a',
        title: '新建文档',
        toolKind: 'edit',
        detail: { diffs },
        state: { status: 'pending' },
        options: [{ kind: 'allow_once', optionId: 'once', label: 'Allow once' }],
      },
    },
  ])
  const previous = pane.getByRole('button', { name: '上一组改动' })
  await expect(pane.getByText('新建文档')).toBeInViewport()
  await pane.getByRole('button', { name: '下一组改动' }).click()
  await expect(pane.getByText('docs/doc-13')).toBeInViewport()
  await pane.focus()
  await page.keyboard.press('End')
  await expect.poll(gap).toBe(0)
  await previous.click()
  await expect(pane.getByText('docs/doc-1', { exact: true })).toBeInViewport({ timeout: 2000 })
  await expect(pane.locator('.approval-options')).not.toBeInViewport()
})

test('横屏短窗口仍有阅读空间，键盘焦点不会被导航按钮遮住', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 })
  const { pane, latest, push } = await open(page, rows(1))
  await expect(pane.getByText('段落 29')).toBeVisible()
  await pane.focus()
  await page.keyboard.press('Home')
  await expect(latest).toBeVisible()
  expect(await pane.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(100)
  expect((await latest.boundingBox())!.y).toBeGreaterThanOrEqual(
    await pane.evaluate((el) => el.getBoundingClientRect().bottom),
  )
  await page.keyboard.press('Tab')
  await expect(pane.getByRole('button', { name: '查看原文' }).first()).toBeFocused()
  await expect(page.getByRole('button', { name: '取消回合' })).toBeInViewport({
    ratio: 1,
    timeout: 2000,
  })
  await page.setViewportSize({ width: 568, height: 320 })
  await expect(page.getByRole('button', { name: '取消回合' })).toBeInViewport({
    ratio: 1,
    timeout: 2000,
  })
  push({ type: 'turn', sessionId: 's', turn: { ...currentTurn, status: 'completed', endedAt: at } })
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport({
    ratio: 1,
    timeout: 2000,
  })
  await expect(page.getByRole('textbox', { name: '消息' })).toBeInViewport({
    ratio: 1,
    timeout: 2000,
  })
})

test('展开实时长文后上翻阅读，正式记录到达时不收起、不跳到底部', async ({ page }) => {
  const { pane, push, latest } = await open(page, [reply(1)])
  await expect(pane.getByText('段落 1')).toBeVisible()
  const text = '一行很长的回答。\n'.repeat(1800)
  push({
    type: 'live',
    sessionId: 's',
    turnId: 't',
    event: { kind: 'message_delta', messageId: 'm2', offset: 0, text },
  })
  await pane.getByRole('button', { name: '展开全文' }).click()
  await pane.evaluate((el) => {
    el.scrollTop = 1000
  })
  await expect(latest).toBeVisible()
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBe(1000)
  const top = await pane.locator('.na-live').evaluate((el) => el.getBoundingClientRect().top)
  push({ type: 'record', sessionId: 's', record: reply(2, text) })
  const saved = pane.locator('[data-record-id="2"]')
  await expect(saved).toBeAttached()
  await expect(saved.getByRole('button', { name: '收起全文' })).toHaveCount(1, { timeout: 2000 })
  expect(
    await saved.locator('article').evaluate((el) => el.getBoundingClientRect().top),
  ).toBeCloseTo(top, 0)
})
