import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type {
  CenterToWeb,
  CenterToWebV2,
  Session,
  TimelineRecord,
  HistoryRecord,
  SegmentRow,
  SegmentMember,
} from '@nerveagents/protocol'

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

function history(row: TimelineRecord, revision = '1'): HistoryRecord {
  return { ...row, recordId: String(row.id), revision }
}
interface Section {
  row: SegmentRow
  members: SegmentMember[]
  limit: number
}

// 用构建后的网页，控制推送和分页的先后。连中心的真实路径另见 journey。
async function open(
  page: Page,
  records: TimelineRecord[],
  older: TimelineRecord[] = [],
  delay?: Promise<void>,
  section?: Section,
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
  const changed: HistoryRecord[] = []
  let revision = '1'
  const version = () => ({ view: 2 as const, epoch: 'first', revision })
  function window(rows: (HistoryRecord | SegmentMember)[], hasBefore = false, hasAfter = false) {
    return {
      ...version(),
      records: rows,
      segments: [],
      turns: [],
      page: { first: rows[0]?.recordId, last: rows.at(-1)?.recordId, hasBefore, hasAfter },
    }
  }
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
          toolReaders: [{ kind: 'command', runtime: 'input', history: 'input_output' }],
          lastSeenAt: null,
        },
      })
    if (path === '/api/sessions/s') return route.fulfill({ json: session })
    if (url.searchParams.get('view') !== '2' || url.searchParams.get('epoch') !== 'first')
      return route.abort()
    if (path === '/api/sessions/s/timeline/changes') {
      const last = Number(url.searchParams.get('after'))
      return route.fulfill({
        json: {
          ...version(),
          upper: revision,
          changes: changed.filter((r) => Number(r.revision) > last),
        },
      })
    }
    if (path === '/api/sessions/s/approvals/pending')
      return route.fulfill({
        json: window(
          [...changed, ...(section?.members ?? [])].filter(
            (r) => r.kind === 'approval' && r.body.state.status === 'pending',
          ),
        ),
      })
    if (section && path === '/api/sessions/s/segments/10/records') {
      const after = url.searchParams.get('after')
      const before = url.searchParams.get('before')
      const around = url.searchParams.get('around')
      const i = section.members.findIndex((r) => r.recordId === (after ?? before ?? around))
      const start = after
        ? i + 1
        : before
          ? Math.max(0, i - section.limit)
          : around
            ? Math.max(0, i - 5)
            : 0
      const entries = section.members.slice(start, before ? i : start + section.limit)
      return route.fulfill({
        json: {
          ...window(entries, start > 0, start + entries.length < section.members.length),
          segment: section.row,
        },
      })
    }
    if (path === '/api/sessions/s/records') {
      if (url.searchParams.get('before') === String(records[0]?.id))
        return route.fulfill({ json: window(older.map((r) => history(r))) })
      await delay
      const main = records.map((r) => history(r))
      if (section) main.unshift(section.row)
      return route.fulfill({ json: window(main, older.length > 0) })
    }
    return route.abort()
  })
  let send!: (event: CenterToWebV2) => void
  function change(row: HistoryRecord) {
    revision = String(Number(revision) + 1)
    changed.push({ ...row, revision })
    send({ type: 'timeline_changed', sessionId: 's', ...version() })
  }
  function push(event: Exclude<CenterToWeb, { type: 'approval' | 'subscribed' }>) {
    if (event.type === 'record') change(history(event.record))
    else send(event)
  }
  await page.routeWebSocket(/\/api\/ws\?view=2$/, (socket) => {
    send = (event) => socket.send(JSON.stringify(event))
    socket.onMessage((raw) => {
      if (JSON.parse(String(raw)).type === 'subscribe')
        send({ type: 'subscribed', session, ...version() })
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
  return {
    pane,
    offset,
    gap,
    push,
    change,
    send,
    latest: page.getByRole('button', { name: '回到最新消息' }),
  }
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

function largeSegment(): Section {
  const row: SegmentRow = {
    turnId: 't',
    kind: 'segment',
    at,
    revision: '1',
    recordId: '10',
    body: {
      lastRecordId: '300',
      closedBy: '301',
      calls: 287,
      approvals: 3,
      pending: 2,
      approved: 0,
      refused: 0,
      expired: 1,
      answered: 0,
      queued: 0,
      running: 0,
      succeeded: 286,
      failed: 1,
      cancelled: 0,
      unknown: 0,
    },
  }
  const members: SegmentMember[] = []
  for (let i = 10; i <= 300; i++) {
    if (i === 200) continue
    const base = { turnId: 't', recordId: String(i), at, segmentId: '10', revision: '1' }
    if (i === 12 || i === 13 || i === 109) {
      members.push({
        ...base,
        kind: 'approval',
        call: {
          recordId: String(i === 109 ? 108 : 10),
          segmentId: '10',
          callKey: i === 109 ? 'c108' : 'c10',
        },
        body: {
          approvalId: 'a' + i,
          toolKind: 'read',
          detail: { command: 'check' },
          options: [{ kind: 'allow_once', label: 'Yes', optionId: 'one' }],
          title: '确认记录 ' + i,
          state: i === 12 ? { status: 'expired' } : { status: 'pending' },
        },
      })
    } else
      members.push({
        ...base,
        kind: 'tool_call',
        body: {
          callKey: 'c' + i,
          availability: 'available',
          reader: 'command',
          approvals: i === 108 ? [{ segmentId: '10', recordId: '109', approvalId: 'a109' }] : [],
          summary: {
            action: 'read_file',
            path: i === 151 ? 'a'.repeat(495) + '.ts' : 'src/part-' + i + '.ts',
            status: i === 11 ? 'failed' : 'succeeded',
            history: 'input_output',
            runtime: 'input',
          },
        },
      })
  }
  return { row, members, limit: 200 }
}

test('窄屏长段按卡定位，卡片增高后原行偏移及焦点保留，收起仍可答复', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 })
  const section = largeSegment()
  const { pane, change } = await open(
    page,
    [
      {
        kind: 'notice',
        id: 200,
        turnId: 't',
        at,
        body: { code: 'agent_command_not_allowed', message: 'blocked' },
      },
      reply(301),
    ],
    [],
    undefined,
    section,
  )
  const header = pane.getByRole('button', { name: /287 次工具调用 · 3 次审批 · 1 次失败/ })
  const find = (id: number) => pane.locator('[data-record-id="' + id + '"]')
  await expect(header).toHaveAttribute('aria-expanded', 'false')
  await expect(find(13)).toHaveCount(1)
  await expect(find(109)).toHaveCount(1)
  await expect(find(108)).toHaveCount(0)
  await find(109).getByRole('button', { name: '定位工具调用' }).click()
  await expect(find(108)).toBeFocused()
  const headerButton = find(108).locator('button.na-tool-main')
  await expect(headerButton).toHaveAttribute('aria-expanded', 'false')
  await expect(headerButton.getByRole('button')).toHaveCount(0)
  await find(108).getByRole('button', { name: '返回待审批' }).click()
  await expect(find(109)).toBeFocused()
  await expect(headerButton).toHaveAttribute('aria-expanded', 'false')
  await expect(find(13)).not.toBeFocused()
  await expect(find(200)).toHaveCount(1)
  await expect(find(151)).toBeAttached()
  await find(151).focus()
  await find(150).evaluate((el) => {
    const parent = el.closest('[role="region"]')!
    parent.scrollTop += el.getBoundingClientRect().top - parent.getBoundingClientRect().top + 7
  })
  const reading = async () =>
    find(150).evaluate((el) => ({
      id: el.getAttribute('data-record-id'),
      offset: Math.round(
        el.getBoundingClientRect().top - el.closest('[role="region"]')!.getBoundingClientRect().top,
      ),
      focus: el.ownerDocument.activeElement?.closest('li')?.getAttribute('data-record-id'),
    }))
  const expected = { id: '150', offset: -7, focus: '151' }
  await expect.poll(reading).toEqual(expected)
  const card = section.members.find((m) => m.recordId === '109')
  if (card?.kind !== 'approval') throw new Error('missing card')
  section.limit = 100
  section.row.revision = '2'
  card.revision = '2'
  card.body.detail.command = '核实内容 '.repeat(100)
  change(section.row)
  await expect(
    find(109)
      .getByText(/核实内容/)
      .first(),
  ).toBeAttached()
  await expect.poll(reading).toEqual(expected)
  expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  expect(await page.locator('html').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await header.click()
  await expect(find(109)).toHaveCount(1)
  await expect(find(150)).toHaveCount(0)
  await expect(find(200)).toHaveCount(1)
  await find(109).getByRole('button', { name: '定位原记录' }).click()
  await expect(find(109)).toBeFocused()
  await expect(header).toHaveAttribute('aria-expanded', 'true')
})

test('正式结论收起正在阅读的调用时，视口和键盘焦点退回原段概括', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 })
  const section = largeSegment()
  delete section.row.body.closedBy
  const { pane, change } = await open(page, rows(301), [], undefined, section)
  const line = pane.locator('[data-record-id="151"]')
  await expect(line).toBeAttached()
  await line.focus()
  await line.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await expect(line).toBeFocused()
  await expect(page.getByRole('button', { name: '回到最新消息' })).toBeVisible()
  section.row.body.closedBy = '301'
  section.row.revision = '2'
  change(section.row)
  const summary = pane.getByRole('button', { name: /287 次工具调用/ })
  await expect(line).toHaveCount(0, { timeout: 3000 })
  await expect(summary).toBeInViewport({ timeout: 2000 })
  await expect(summary).toBeFocused({ timeout: 2000 })
})

function gate() {
  let release!: () => void
  const wait = new Promise<void>((ok) => (release = ok))
  return { wait, release }
}
test('后台补齐期间持续编辑草稿不丢焦点', async ({ page }) => {
  const { pane, change } = await open(page, [reply(1)])
  const edit = page.getByRole('textbox', { name: '消息' })
  await edit.fill('A')
  await expect(edit).toBeFocused()
  const paused = gate()
  const seen = gate()
  await page.route('**/api/sessions/s/timeline/changes?*', async (route) => {
    seen.release()
    await paused.wait
    await route.fallback()
  })
  change(history(reply(2)))
  try {
    await seen.wait
    await expect(edit).toBeEnabled({ timeout: 1200 })
    await expect(edit).toBeFocused()
    await page.keyboard.type('B')
  } finally {
    paused.release()
  }
  await expect(pane.getByText('段落 2', { exact: true })).toBeAttached()
  await expect(edit).toBeEnabled()
  await expect(edit).toHaveValue('AB')
  await expect(edit).toBeFocused({ timeout: 500 })
})
test('主列表仍在加载时已核实的待办独立可答', async ({ page }) => {
  const paused = gate()
  const seen = gate()
  page.on('response', (res) => {
    if (res.url().includes('/approvals/pending?')) seen.release()
  })
  const section = largeSegment()
  const { pane } = await open(page, [reply(301)], [], paused.wait, section)
  try {
    await seen.wait
    await expect(page.getByRole('button', { name: '取消回合' })).toBeEnabled()
    await expect(
      pane.locator('[data-record-id="109"]').getByRole('button', { name: /允许一次/ }),
    ).toBeEnabled({ timeout: 2000 })
    await expect(page.locator('.activity')).toContainText('审批')
  } finally {
    paused.release()
  }
})
for (const target of [150, 250, '换号', '待办定位', '离线收起'] as const)
  test('换代只按相同调用恢复阅读位置 ' + target, async ({ page }) => {
    const section = largeSegment()
    const jumping = target === '待办定位'
    if (jumping) {
      const card = section.members.find((r) => r.recordId === '109')
      if (card?.kind !== 'approval') throw new Error('missing card')
      card.call = { callKey: 'c250', recordId: '250', segmentId: '10' }
    }
    if (target === '离线收起') delete section.row.body.closedBy
    const { pane, send } = await open(page, [reply(301)], [], undefined, section)
    const header = pane.getByRole('button', { name: /287 次工具调用/ })
    if (jumping)
      await pane
        .locator('[data-record-id="109"]')
        .getByRole('button', { name: '定位工具调用' })
        .click()
    else if (target !== '离线收起') await header.click()
    if (target === 250) await pane.getByRole('button', { name: '加载后续调用' }).click()
    const id = target === 250 || jumping ? 250 : 150
    const line = pane.locator('[data-record-id="' + id + '"]')
    const next = pane.locator('[data-record-id="' + (id + 1) + '"]')
    await next.focus()
    // 滚动事件在下一次绘制前分发。等网页处理完这次阅读动作再切换订阅。
    await line.evaluate(async (el) => {
      const parent = el.closest('[role="region"]')!
      const moved = new Promise<void>((resolve) =>
        parent.addEventListener('scroll', () => resolve(), { once: true }),
      )
      parent.scrollTop += el.getBoundingClientRect().top - parent.getBoundingClientRect().top + 7
      await moved
    })
    const offset = () =>
      line.evaluate((el) =>
        Math.round(
          el.getBoundingClientRect().top -
            el.closest('[role="region"]')!.getBoundingClientRect().top,
        ),
      )
    await expect.poll(offset).toBe(-7)
    const wait = gate()
    if (target === '换号') {
      for (const r of section.members)
        if (r.kind === 'tool_call' && Number(r.recordId) >= id) r.body.callKey += 'changed'
    }
    await page.route('**/api/sessions/s/**', async (route) => {
      const url = new URL(route.request().url())
      const version = { epoch: 'second', view: 2, revision: '1' }
      const window = (
        records: (HistoryRecord | SegmentMember)[],
        hasBefore = false,
        hasAfter = false,
      ) => ({
        ...version,
        records,
        turns: [],
        segments: [],
        page: { first: records[0]?.recordId, last: records.at(-1)?.recordId, hasBefore, hasAfter },
      })
      if (url.pathname.includes('segments')) {
        const after = url.searchParams.get('after')
        const around = url.searchParams.get('around')
        const start = after
          ? section.members.findIndex((r) => r.recordId === after) + 1
          : around
            ? Math.max(0, section.members.findIndex((r) => r.recordId === around) - 5)
            : 0
        return route.fulfill({
          json: {
            ...window(
              section.members.slice(start, start + 200),
              start > 0,
              start + 200 < section.members.length,
            ),
            segment: section.row,
          },
        })
      }
      if (url.pathname.includes('approvals'))
        return route.fulfill({
          json: window(
            section.members.filter(
              (r) => r.kind === 'approval' && r.body.state.status === 'pending',
            ),
          ),
        })
      if (url.pathname.endsWith('records')) {
        await wait.wait
        return route.fulfill({ json: window([section.row, history(reply(301))]) })
      }
      return route.fallback()
    })
    send({ type: 'subscribed', session, epoch: 'second', view: 2, revision: '1' })
    await expect(line).toHaveCount(0, { timeout: 3000 })
    section.row.body.closedBy = '301'
    wait.release()
    if (target === '离线收起') {
      await expect(header).toHaveAttribute('aria-expanded', 'false')
      await expect(header).toBeFocused({ timeout: 3000 })
      await expect(header).toBeInViewport()
      return
    }
    await expect(header).toHaveAttribute('aria-expanded', 'true', { timeout: 3000 })
    await expect(line).toHaveCount(1, { timeout: 3000 })
    if (target === '换号') {
      await expect(next).not.toBeFocused()
      expect(await offset()).not.toBe(-7)
    } else {
      await expect.poll(offset, { timeout: 2000 }).toBe(-7)
      await expect(next).toBeFocused({ timeout: 2000 })
    }
  })

test('窄屏长路径只占一行，整行可点，无法回看时只在行内说明原因', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const section = largeSegment()
  const row = section.members.find((r) => r.recordId === '151')
  if (row?.kind !== 'tool_call') throw new Error('missing call')
  row.body.availability = 'unsupported'
  row.body.summary.history = 'unsupported'
  const path = row.body.summary.path!
  let reads = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/detail')) reads++
  })
  const { pane } = await open(page, [reply(301)], [], undefined, section)
  const group = pane.locator('.na-segment-toggle')
  await group.click()
  const item = pane.locator('[data-record-id="151"] .na-tool')
  const button = item.locator('button.na-tool-main')
  await expect(button).toHaveAccessibleName(new RegExp('读取.*' + path + '.*成功'))
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(item.getByRole('button')).toHaveCount(1)
  await expect(item).not.toContainText('不支持')
  const short = pane.locator('[data-record-id="150"] button.na-tool-main')
  const height = await short.evaluate((el) => el.clientHeight)
  const box = await button.evaluate((el) => ({
    width: el.clientWidth,
    height: el.clientHeight,
  }))
  const clipped = await button
    .locator('*')
    .evaluateAll((nodes) =>
      nodes.some(
        (node) =>
          node.ownerDocument.defaultView!.getComputedStyle(node).textOverflow === 'ellipsis' &&
          node.scrollWidth > node.clientWidth,
      ),
    )
  expect(box.height).toBe(height)
  expect(clipped).toBe(true)
  const position = { x: box.width - 4, y: Math.floor(box.height / 2) }
  await button.click({ position })
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  await expect(item.locator('.na-detail')).toContainText('不支持')
  await expect(item.getByRole('button')).toHaveCount(1)
  expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await button.click({ position })
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(item.locator('.na-detail')).toHaveCount(0)
  expect(reads).toBe(0)
})

test('窄屏搜索与目录命令按原文省略，只有实际查询失败才提供重试', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const section = largeSegment()
  const search = 'rg -n "<img>" "https://example.invalid/?p=1&k=2" ' + '目录/'.repeat(50)
  const ls = "ls -la 'docs/带  空格的路径'"
  const items = [
    ['150', 'unavailable', 'search', 'rg_search', search, '只有概览'],
    ['151', 'pending', 'run_command', 'ls_files', ls, '等待调用记录同步'],
    ['152', 'available', 'search', 'rg_search', search, '本次读取失败'],
  ] as const
  for (const [id, availability, action, hint, preview] of items) {
    const row = section.members.find((r) => r.recordId === id)
    if (row?.kind !== 'tool_call') throw new Error('missing call')
    row.body.availability = availability
    row.body.summary = {
      action,
      hint,
      preview,
      status: 'succeeded',
      history: 'input_output',
      runtime: 'input',
    }
  }
  const requests: string[] = []
  page.on('request', (req) => {
    if (req.url().includes('/detail') || req.url().includes('example.invalid'))
      requests.push(req.url())
  })
  const { pane } = await open(page, [reply(301)], [], undefined, section)
  const url = 'http://reading.test/api/sessions/s/tools/c152/detail'
  await page.route(url, (route) =>
    route.fulfill({
      json: {
        view: 2,
        epoch: 'first',
        sessionId: 's',
        callKey: 'c152',
        ok: false,
        reason: 'unavailable',
      },
    }),
  )
  await pane.locator('.na-segment-toggle').click()
  for (const [id, availability, , , preview, message] of items) {
    const item = pane.locator('[data-record-id="' + id + '"] .na-tool')
    const button = item.locator('.na-tool-main')
    expect(await button.textContent()).toBe(preview)
    if (preview === search)
      expect(
        await button
          .locator('.na-tool-title')
          .evaluate(
            (el) =>
              el.scrollWidth > el.clientWidth &&
              el.ownerDocument.defaultView!.getComputedStyle(el).textOverflow === 'ellipsis',
          ),
      ).toBe(true)
    await button.click()
    await expect(item.locator('.na-detail')).toContainText(message)
    expect(await item.locator('.na-detail-title').textContent()).toContain(preview)
    await expect(item.locator('a,img')).toHaveCount(0)
    expect(await pane.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    const retry = item.getByRole('button', { name: '重试' })
    if (availability === 'available') {
      expect(requests).toEqual([url])
      await retry.click()
      await expect(retry).toBeEnabled()
      expect(requests).toEqual([url, url])
    } else {
      await expect(retry).toHaveCount(0)
      expect(requests).toEqual([])
    }
    await button.click()
    expect(await button.textContent()).toBe(preview)
  }
})

test('两条同高的不可读说明直接切换，当前行仍在视野内', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 })
  const section = largeSegment()
  for (const row of section.members) {
    if (row.kind === 'tool_call') row.body.availability = 'unsupported'
  }
  const { pane } = await open(page, [reply(301)], [], undefined, section)
  await pane.locator('.na-segment-toggle').click()
  const first = pane.locator('[data-record-id="163"]')
  const next = pane.locator('[data-record-id="164"]')
  await first.locator('.na-tool-main').click()
  await expect(first.locator('.na-detail')).toContainText('不支持')
  const button = next.locator('.na-tool-main')
  await button.evaluate((el) => el.scrollIntoView({ block: 'start' }))
  await button.click()
  await expect(first.locator('.na-detail')).toHaveCount(0)
  await expect(next.locator('.na-detail')).toContainText('不支持')
  await expect(button).toBeFocused()
  await expect(button).toBeInViewport({ ratio: 0.95, timeout: 2000 })
})

test('长详情切换后当前行留在视野内，刷新保留可见焦点，Esc 回到当前行', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 })
  const { pane } = await open(page, rows(301), [], undefined, largeSegment())
  await pane.locator('.na-segment-toggle').click()
  let reads = 0
  await page.route('**/tools/*/detail', (route) => {
    const callKey = route.request().url().split('/').at(-2)
    // 比视野更高的旧详情收起后，新行和刷新键都可能移到屏幕外。
    const text = ++reads === 3 ? '更新结果' : '一行输出\n'.repeat(100)
    return route.fulfill({
      json: {
        view: 2,
        epoch: 'first',
        sessionId: 's',
        callKey,
        ok: true,
        detail: {
          source: 'history',
          capturedAt: at,
          nativeCoverage: 'complete',
          truncated: false,
          blocks: [{ kind: 'output', state: 'present', text }],
        },
      },
    })
  })
  const first = pane.locator('[data-record-id="150"]')
  const next = pane.locator('[data-record-id="152"]')
  const header = next.locator('.na-tool-main')
  await first.locator('.na-tool-main').click()
  await expect(first.locator('pre')).toContainText('一行输出')
  await header.click()
  await expect(next.locator('pre')).toContainText('一行输出')
  await expect(first.locator('.na-detail')).toHaveCount(0)
  await expect(header).toBeFocused()
  await expect(header).toBeInViewport({ timeout: 2000 })
  const refresh = next.getByRole('button', { name: '刷新' })
  await refresh.press('Enter')
  await expect(next.locator('pre')).toHaveText('更新结果')
  await expect(refresh).toBeFocused()
  await expect(refresh).toBeInViewport({ timeout: 2000 })
  await page.keyboard.press('Escape')
  await expect(next.locator('.na-detail')).toHaveCount(0)
  await expect(header).toBeFocused()
  await expect(header).toBeInViewport()
  expect(reads).toBe(3)
})

test('窄屏详情只在点击时读取，刷新和退出都清空，键盘回到原行', async ({ page, context }) => {
  const calls: string[] = []
  const marker = 'fixture-visible-in-one-row'
  const other = await context.newPage()
  for (const tab of [page, other]) {
    await tab.setViewportSize({ width: 390, height: 620 })
    tab.on('request', (req) => {
      if (req.url().includes('/detail') || req.url().includes('example.invalid'))
        calls.push(req.url())
    })
    const { pane } = await open(tab, rows(301), [], undefined, largeSegment())
    await pane.getByRole('button', { name: /287 次工具调用/ }).click()
    await pane.locator('[data-record-id="151"] button.na-tool-main').hover()
  }
  expect(calls).toEqual([])
  const next = gate()
  const url = 'http://reading.test/api/sessions/s/tools/c151/detail'
  await page.route(url, async (route) => {
    const req = route.request()
    expect(req.method()).toBe('POST')
    expect(req.postDataJSON()).toEqual({ view: 2, epoch: 'first' })
    expect(await req.headerValue('idempotency-key')).toBeNull()
    if (calls.length > 1) await next.wait
    await route.fulfill({
      json: {
        view: 2,
        epoch: 'first',
        sessionId: 's',
        callKey: 'c151',
        ok: true,
        detail: {
          source: 'history',
          capturedAt: at,
          nativeCoverage: 'partial',
          truncated: true,
          blocks: [
            {
              kind: 'output',
              state: 'present',
              text:
                marker +
                calls.length +
                '<img src="https://example.invalid/">\x1b[' +
                '字'.repeat(500),
            },
            { kind: 'output', state: 'omitted' },
          ],
        },
      },
    })
  })
  const item = page.locator('[data-record-id="151"] .na-tool')
  const button = item.locator('button.na-tool-main')
  await button.press('Enter')
  const detail = item.locator('.na-detail')
  const pre = detail.locator('pre')
  await expect(pre).toContainText(marker + '1')
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  await expect(button).toBeInViewport()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(pre).toContainText('\\u001b[')
  await expect(pre).toContainText('〔此处已省略〕')
  await expect(detail.locator('img')).toHaveCount(0)
  expect(await pre.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  expect(
    await detail.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth &&
        el.ownerDocument.documentElement.scrollWidth <=
          el.ownerDocument.documentElement.clientWidth,
    ),
  ).toBe(true)
  await expect(other.locator('body')).not.toContainText(marker)
  expect(calls).toEqual([url])
  const refresh = detail.getByRole('button', { name: '刷新' })
  await refresh.press('Enter')
  await expect(detail).toContainText('正在读取详情')
  await expect(refresh).toBeFocused()
  await expect(refresh).toBeDisabled()
  await page.keyboard.press('Enter')
  await expect(detail).not.toContainText(marker)
  next.release()
  await expect(pre).toContainText(marker + '2')
  await expect(refresh).toBeFocused()
  await expect(detail.getByText('详情已更新')).toHaveAttribute('role', 'status')
  await page.keyboard.press('Escape')
  await expect(detail).toHaveCount(0)
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(button).toBeFocused()
  await expect(button).toBeInViewport()
  expect(calls).toEqual([url, url])
  // 收起整段也要销毁展开内容。再次展开段落不自动恢复这份详情。
  await button.click()
  await expect(pre).toContainText(marker + '3')
  const group = page.locator('.na-segment-toggle')
  await group.click()
  await expect(item).toHaveCount(0)
  await group.click()
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(detail).toHaveCount(0)
  expect(calls).toEqual([url, url, url])
  for (const tab of [page, other]) {
    await expect(tab.locator('body')).not.toContainText(marker)
    expect(tab.url()).not.toContain(marker)
    expect(
      await tab.evaluate(
        (value) => JSON.stringify([localStorage, sessionStorage]).includes(value),
        marker,
      ),
    ).toBe(false)
  }
  await other.close()
})
