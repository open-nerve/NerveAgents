import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { CenterToWeb, RecordPage, Session } from '@nerveagents/protocol'
import {
  chromium,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test'
import { fakeAgent, type Step } from '../../edge/test/fake-agent/scenario.js'
import { probe, checkPreviousEpoch } from './upgrade-probes.js'
import { switchingCenter } from './upgrade-center.js'
import { guard } from './setup.js'
import { within } from './center.js'
import { install } from './install.js'
import { signIn } from './journey.js'

type Center = Awaited<ReturnType<typeof switchingCenter>>
type Cleanup = (() => Promise<void>)[]
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const editor = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true })
const allow = (page: Page) => page.getByRole('button', { name: /允许一次/ })
const stored = '已经同步的旧消息'
const tail = '升级时尚未确认的尾段'
const fresh = '从原生会话继续'
const draft = '升级前页面未送出的文字'
const afterRollback = '切回后仍能使用首版'
const afterRepair = '切换期间的补传结果'
const repairedApproval = '在修复副本回答原审批'
const continued = '从修复副本继续原会话'
const oldApproval = '原有审批的命令'
const newApproval = '升级后审批的命令'

// 外部容器启停可能使 Chromium 的首个 GET 在接收响应前失败。只重开这个新标签一次。
async function openTab(context: BrowserContext, url: string) {
  for (let attempt = 0; ; attempt++) {
    const page = await context.newPage()
    page.setDefaultTimeout(20000)
    let changed: boolean
    try {
      await page.goto(url, { waitUntil: 'commit' })
      return page
    } catch (error) {
      changed = error instanceof Error && error.message.includes('net::ERR_NETWORK_CHANGED')
    }
    if (attempt || !changed) throw new Error('Could not open a browser tab')
    await page.close()
  }
}
async function login(browser: Browser, center: Center) {
  const context = await browser.newContext({ locale: 'zh-CN', ignoreHTTPSErrors: true })
  const page = await openTab(context, center.url + '/')
  await signIn(page, center)
  return page
}
function reviewed(cwd: string, id: string, command: string, text: string): Step[] {
  return [
    { do: 'tool', id, kind: 'execute', titles: ['检查样本'], command: { cwd, command } },
    { do: 'permission', toolId: id, title: '检查样本' },
    { do: 'tool', id, kind: 'execute', titles: [], status: 'completed' },
    { do: 'message', id: 'msg-' + id, parts: [text] },
  ]
}
async function prompt(page: Page, text: string) {
  const box = editor(page)
  await box.fill(text)
  await expect(button(page, '发送')).toBeEnabled()
  await box.press('Enter')
}
async function createSession(page: Page) {
  await button(page, '新建会话').click()
  await page.getByRole('dialog').getByRole('combobox', { name: '模型' }).selectOption('fake-small')
  await button(page, '创建').click()
  await page.waitForURL('**/sessions/*')
}

const sessionId = (url: string) => {
  const value = new URL(url).pathname.split('/').at(-1)
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid fixture session')
  return value
}
async function connect(page: Page, center: Center, name: string, undo: Cleanup) {
  const home = mkdtempSync(join(tmpdir(), 'nerveagents-browser-edge-'))
  const clear = guard(() => rmSync(home, { recursive: true, force: true }))
  undo.push(async () => clear())
  const cwd = join(home, name)
  await mkdir(cwd)
  const agent = await fakeAgent({
    byPrompt: {
      建立旧会话: reviewed(cwd, 'early', oldApproval, stored),
      暂存: [
        { do: 'message', id: 'before', parts: ['已开始'] },
        { do: 'tool', id: 'batch', kind: 'execute', titles: ['检查暂存'], status: 'completed' },
        { do: 'gate', file: 'finish' },
        { do: 'message', id: 'late', parts: [tail] },
      ],
      继续原会话: reviewed(cwd, 'later', newApproval, fresh),
      切回后续用: [{ do: 'message', id: 'old-again', parts: [afterRollback] }],
      修复前待审批: reviewed(cwd, 'repair', '独立核对原卡', repairedApproval),
      建立补传会话: [{ do: 'message', id: 'start-repair', parts: ['已建立补传会话'] }],
      修复期间补传: [
        { do: 'message', id: 'before-repair', parts: ['修复前已同步'] },
        {
          do: 'tool',
          id: 'tracked',
          kind: 'execute',
          titles: ['核对新写入'],
          command: { cwd, command: '检查修复' },
          status: 'completed',
        },
        { do: 'gate', file: 'repair' },
        { do: 'message', id: 'during-repair', parts: [afterRepair] },
      ],
      修复后继续: [{ do: 'message', id: 'continued', parts: [continued] }],
    },
  })
  undo.push(agent.cleanup)
  await button(page, '添加机器').click()
  const command = await page.getByLabel('安装命令', { exact: true }).textContent()
  if (!command) throw new Error('Missing command')
  const edge = await install({
    home,
    cert: center.cert,
    proxyUrl: center.url,
    command,
    agent: {
      scenario: agent.env['FAKE_AGENT_SCENARIO']!,
      state: agent.env['FAKE_AGENT_STATE']!,
    },
  })
  undo.push(edge.stop)
  const { machineId } = JSON.parse(await readFile(join(home, 'edge', 'config.json'), 'utf8')) as {
    machineId: string
  }
  await expect(page.getByText('机器已接入', { exact: true })).toBeVisible()
  await button(page, '完成').click()
  // 两个安装包来自同一台测试宿主，不能用显示名挑选机器。
  const context = page.context()
  await page.close()
  page = await openTab(context, center.url + '/machines/' + encodeURIComponent(machineId))
  await expect(page.getByText('在线', { exact: true })).toBeVisible()
  await button(page, '添加项目').click()
  const dialog = page.getByRole('dialog')
  await dialog
    .getByRole('textbox')
    .fill(cwd)
    .catch(() => {
      throw new Error('Cannot select test directory')
    })
  await dialog.getByRole('button', { name: '添加项目' }).click()
  await page.locator('a[href*="/projects/"]').click()
  await page.waitForURL('**/projects/*')
  const project = page.url()
  await createSession(page)
  await prompt(page, '建立旧会话')
  await allow(page).click()
  await expect(page.getByText(stored, { exact: true })).toBeVisible()
  await expect(page.locator('.approval-card.answered')).toHaveCount(1)
  await expect.poll(async () => (await edge.status())?.waitingRecords).toBe(0)
  return { page, home, edge, agent, project, url: page.url() }
}

// 只替换私有 HOME 的 systemctl。旧命令下载、校验包、加锁、停止、选择程序并等待状态全部走产品。
async function upgrade({ edge, home }: Awaited<ReturnType<typeof connect>>, undo: Cleanup) {
  const command = edge.upgrade()
  try {
    const stopped = await within(
      Promise.race([edge.exited, command.exited.then(() => false)]),
      90000,
      'Original service did not stop',
    )
    if (!stopped) throw new Error('Original service exited abnormally')
    const index = undo.indexOf(edge.stop)
    if (index >= 0) undo.splice(index, 1)
    await unlink(join(home, 'enable'))
    const until = performance.now() + 20000
    while (!existsSync(join(home, 'restart'))) {
      if (command.done() || performance.now() >= until)
        throw new Error('Legacy upgrade did not request a start')
      await sleep(40)
    }
    const replacement = edge.restart()
    undo.push(replacement.stop)
    if (!(await within(command.exited, 25000, 'Upgrade command did not finish')))
      throw new Error('Legacy upgrade command failed')
    // 升级命令先收到活动目录启用前的应答。等真正上线、补传并确认，不能把临时应答里的零当作已清空。
    await expect
      .poll(
        async () => {
          const ready = await edge.status().catch(() => undefined)
          return (
            ready?.version === '0.1.1' &&
            !ready.awaitingActivation &&
            ready.link === 'online' &&
            !ready.recovering &&
            ready.waitingRecords === 0
          )
        },
        { timeout: 45000 },
      )
      .toBe(true)
  } finally {
    await command.force()
  }
}

// 升级前就在监听。不能仅凭旧页还在显示，推断它没收到不认识的新字段。
function watchLegacy(page: Page) {
  let subscriptions = 0,
    connections = 0,
    invalid = false,
    approval = 0,
    answered = 0
  page.on('websocket', (ws) => {
    connections++
    if (new URL(ws.url()).searchParams.has('view')) invalid = true
    ws.on('framereceived', ({ payload }) => {
      try {
        const raw = String(payload)
        const event = JSON.parse(raw) as CenterToWeb
        if (!legacyShape(raw)) invalid = true
        if (event.type === 'subscribed') subscriptions++
        if (event.type === 'record') {
          if (!Number.isSafeInteger(event.record.id)) invalid = true
          if (event.record.kind === 'approval') approval = event.record.id
        }
        if (event.type === 'approval' && event.state.status === 'answered')
          answered = event.recordId
      } catch {
        invalid = true
      }
    })
  })
  return {
    get connections() {
      return connections
    },
    get subscriptions() {
      return subscriptions
    },
    assertCard(id: number) {
      expect(approval).toBe(id)
      expect(answered).toBe(id)
      expect(invalid).toBe(false)
    },
  }
}

function legacyShape(raw: string) {
  return !/"(?:revision|view|epoch|segmentId|toolReaders|callKey|eventId|toolMode|coverage)":|"(?:timeline_changed|tool_call|tool_tracking|tool_scope|segment)"/.test(
    raw,
  )
}

async function oldRecords(page: Page, center: Center) {
  const path = new URL(page.url()).pathname
  const data = await page.evaluate(
    async (url) => {
      try {
        const options = {
          mode: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(15000),
        } as const
        const response = await fetch(url, options)
        if (response.status === 200) return await response.text()
      } catch {
        /* 不能传出带请求头的错误 */
      }
    },
    center.url + '/api/sessions/' + path.split('/').at(-1) + '/records',
  )
  if (!data || !legacyShape(data)) throw new Error('Legacy history missing or contains new fields')
  let history: RecordPage
  try {
    history = JSON.parse(data)
  } catch {
    throw new Error('Invalid legacy history')
  }
  expect(history.hasMore).toBe(false)
  expect(history.records.every((r) => Number.isSafeInteger(r.id))).toBe(true)
  return history.records
}

// 页面首屏已经取过入口文件。绕开浏览器的不可变缓存，核对中心仍能返回相同的脚本。
async function legacyEntry(page: Page) {
  const script = await page.locator('script[type="module"][src]').getAttribute('src')
  if (!script) return
  return page.evaluate(async (url) => {
    const opts = {
      cache: 'no-store',
      mode: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    } as const
    const response = await fetch(url, opts)
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('javascript'))
      return
    const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer())
    return Array.from(new Uint8Array(digest))
  }, script)
}

async function exercise(root: string, undo: Cleanup) {
  const center = await switchingCenter(root, undo)
  const browser = await chromium.launch()
  undo.push(() => browser.close())
  const a = await test.step('甲在首版接入并完成一次审批', async () =>
    connect(await login(browser, center), center, '甲', undo))
  const b = await test.step('乙在首版接入并完成一次审批', async () =>
    connect(await login(browser, center), center, '乙', undo))
  await test.step('未开放候选写入时切回原库，首版实际续写后重新升级', async () => {
    await editor(a.page).fill(draft)
    for (const m of [a, b])
      await expect
        .poll(async () => {
          const state = await m.edge.status()
          return (
            state?.version === '0.1.0' && state.runningTurns === 0 && state.waitingRecords === 0
          )
        })
        .toBe(true)
    await center.freeze()
    await center.rollback()
    for (const m of [a, b])
      await expect.poll(async () => (await m.edge.status())?.link).toBe('online')
    await expect(editor(a.page)).toHaveValue(draft)
    await prompt(b.page, '切回后续用')
    await expect(b.page.getByText(afterRollback, { exact: true })).toHaveCount(1)
    await expect
      .poll(async () => {
        const state = await b.edge.status()
        return state?.runningTurns === 0 && state.waitingRecords === 0
      })
      .toBe(true)
    expect(center.sql("SELECT count(*) FROM turn WHERE number=2 AND status='completed'")).toBe('1')
  })
  const menu = await login(browser, center)
  await expect.poll(() => menu.locator('.machine-list li').count()).toBe(2)
  const entry = await legacyEntry(menu)
  expect(entry).toHaveLength(32)
  const original = () => center.sql('SELECT native_session_id FROM session ORDER BY id')
  const bindings = original()
  expect(bindings.split('\n').filter(Boolean)).toHaveLength(2)
  const old = a.page
  const legacy = old.locator('[data-record-id]')
  await expect(legacy).toHaveCount(4)
  const originalRows = await oldRecords(old, center)
  expect(originalRows.map((r) => r.kind)).toEqual([
    'user_message',
    'approval',
    'agent_message',
    'turn_end',
  ])
  const wire = watchLegacy(old)
  await prompt(old, '暂存')
  await expect(old.getByText('已开始', { exact: true })).toBeVisible()
  await expect.poll(async () => (await a.edge.status())?.waitingRecords).toBe(0)
  await editor(old).fill(draft)
  await test.step('冻结入口，旧 Edge 在断线期间完成，恢复备份并迁移', async () => {
    await center.freeze()
    await writeFile(join(a.agent.dir, 'finish'), '')
    await expect
      .poll(async () => {
        const state = await a.edge.status()
        return !!state && state.runningTurns === 0 && state.waitingRecords >= 2
      })
      .toBe(true)
    await center.upgrade()
  })
  const machines = await login(browser, center)
  await expect(machines.getByText('nerveagents-edge upgrade', { exact: true })).toHaveCount(2)
  for (const machine of [a, b])
    await expect.poll(async () => (await machine.edge.status())?.link).toBe('needs_upgrade')
  await expect(editor(old)).toHaveValue(draft)
  const pending = (await a.edge.status())!.waitingRecords
  const seq = () =>
    Number(center.sql(`SELECT last_seq FROM session WHERE id='${sessionId(a.url)}'`))
  const before = seq()
  expect(pending).toBeGreaterThanOrEqual(2)
  await test.step('旧命令从原地址只升级甲并补传尾段', async () => upgrade(a, undo))
  expect(seq() - before).toBe(pending)
  const receipts = center.sql(
    'SELECT seq FROM record_receipt WHERE rejection IS NULL AND NOT gap_before ORDER BY seq',
  )
  expect(receipts.split('\n').map(Number)).toEqual(
    Array.from({ length: pending }, (_, i) => before + i + 1),
  )
  await expect(machines.getByText('nerveagents-edge upgrade', { exact: true })).toHaveCount(1)
  await expect(machines.getByText(/边缘程序需要升级/)).toHaveCount(1)
  await expect(machines.getByText('在线', { exact: true })).toHaveCount(1)
  await expect.poll(async () => (await b.edge.status())?.version).toBe('0.1.0')
  const inactive = await openTab(machines.context(), b.url)
  await expect(inactive.getByText(stored, { exact: true })).toBeVisible()
  await expect(inactive.getByText(afterRollback, { exact: true })).toHaveCount(1)
  await expect(inactive.getByText('需要升级', { exact: true })).toBeVisible()
  await expect(button(inactive, '发送')).toBeDisabled()
  const next = await openTab(machines.context(), a.url)
  await expect(next.getByText(tail, { exact: true })).toHaveCount(1)
  await expect(next.locator('.na-coverage.legacy')).toHaveCount(2)
  await expect(next.locator('.na-segment-toggle')).toHaveCount(0)
  await expect(next.getByText(oldApproval, { exact: true })).toHaveCount(1)
  await expect(old.getByText(tail, { exact: true })).toHaveCount(1)
  await expect(editor(old)).toHaveValue(draft)
  await expect.poll(() => wire.subscriptions).toBe(1)
  const resumed = wire.connections
  await test.step('新页继续派活，旧页只回答原卡一次', async () => {
    await prompt(next, '继续原会话')
    for (const tab of [next, old]) {
      await expect(allow(tab)).toBeEnabled()
      // 新页的调用首行和审批卡都显示命令，各自只能出现一次。旧页仍然只有审批。
      const card = tab.locator('.approval-card').getByText(newApproval, { exact: true })
      await expect(card).toHaveCount(1)
      const rows = tab.locator('.na-tool-main').filter({ hasText: newApproval })
      await expect(rows).toHaveCount(tab === next ? 1 : 0)
      await expect(tab.getByText(newApproval, { exact: true })).toHaveCount(tab === next ? 2 : 1)
    }
    await allow(old).click()
    for (const tab of [next, old])
      await expect(tab.getByText(fresh, { exact: true })).toHaveCount(1)
    await expect(old.locator('.approval-card.answered')).toHaveCount(2)
    await expect(editor(old)).toHaveValue(draft)
    await expect(legacy).toHaveCount(12)
    const rows = await oldRecords(old, center)
    // 两版字段顺序可以不同，但旧记录的值不能变。失败时只输出不匹配的位置。
    expect(originalRows.map((row, i) => isDeepStrictEqual(row, rows[i]))).toEqual(
      originalRows.map(() => true),
    )
    expect(rows.slice(4).map((r) => r.kind)).toEqual([
      'user_message',
      'agent_message',
      'agent_message',
      'turn_end',
      'user_message',
      'approval',
      'agent_message',
      'turn_end',
    ])
    expect(
      await legacy.evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-record-id'))),
    ).toEqual(rows.map((r) => String(r.id)))
    wire.assertCard(rows[9]!.id)
    expect(wire.connections).toBe(resumed)
    expect(wire.subscriptions).toBe(1)
    expect(original() === bindings).toBe(true)
    expect(center.sql("SELECT count(*) FROM approval WHERE status='answered'")).toBe('3')
    expect(center.sql('SELECT count(*) FROM tool_call')).toBe('1')
    expect(center.sql("SELECT count(*) FROM turn WHERE tool_mode='legacy' AND number<3")).toBe('4')
    expect(center.sql("SELECT count(*) FROM turn WHERE tool_mode='enabled' AND number=3")).toBe('1')
  })
  await test.step('停在旧机器列表的网页在升级后首次进入会话', async () => {
    const loads = new Map<string, number>()
    let reloads = 0
    menu.on('response', (resp) => {
      const path = new URL(resp.url()).pathname
      if (resp.request().resourceType() === 'document') reloads++
      if (/\/assets\/Session-[\w-]+\.(js|css)$/.test(path))
        loads.set(path.split('.').at(-1)!, resp.status())
    })
    await menu
      .locator('.machine-list li')
      .filter({ hasText: '在线' })
      .locator('a[href*="/machines/"]')
      .click()
    await menu.locator('a[href*="/projects/"]').click()
    await menu.locator('a[href*="/sessions/"]').click()
    await expect
      .poll(() => Object.fromEntries(loads), { timeout: 7000 })
      .toEqual({ js: 200, css: 200 })
    await expect(menu.getByText(stored, { exact: true })).toBeVisible()
    await expect(menu.locator('.approval-card.answered')).toHaveCount(2)
    await expect(menu.locator('.na-segment-toggle')).toHaveCount(0)
    expect(reloads).toBe(0)
    expect(await legacyEntry(menu)).toEqual(entry)
    const privateHtml = await menu.evaluate(
      async () =>
        (await fetch('./previous/index.html', { mode: 'same-origin', redirect: 'error' })).status,
    )
    expect(privateHtml).toBe(404)
  })
  await test.step('新页按调用回看，旧页主动刷新后得到相同历史', async () => {
    for (const tab of [next, old]) {
      if (tab === old) await old.reload()
      const segment = tab.locator('.na-segment-toggle')
      await expect(segment).toHaveText('1 次工具调用 · 1 次审批')
      await segment.click()
      await expect(tab.locator('.approval-card.answered')).toHaveCount(2)
      await expect(tab.locator('.na-tool')).toHaveCount(1)
      await tab.locator('button.na-tool-main').click()
      await expect(tab.locator('.na-detail-fields')).toContainText('fixture-history-output-native3')
      await tab.keyboard.press('Escape')
    }
  })
  await test.step('已开放写入，从包含新数据的副本修复，拒绝旧代号并继续补传和审批', async () => {
    const sibling = await openTab(machines.context(), a.project)
    await createSession(sibling)
    const side = sessionId(sibling.url())
    const first = sessionId(a.url)
    const latest = () => Number(center.sql(`SELECT last_seq FROM session WHERE id='${side}'`))
    // 甲的两个会话分别保持原审批和断线后完成的第二回合。两者都必须沿用原生绑定。
    await prompt(sibling, '建立补传会话')
    await expect(sibling.getByText('已建立补传会话', { exact: true })).toHaveCount(1)
    const native = original()
    expect(native.split('\n').filter(Boolean)).toHaveLength(3)
    await prompt(sibling, '修复期间补传')
    await expect(sibling.getByText('修复前已同步', { exact: true })).toHaveCount(1)
    await prompt(next, '修复前待审批')
    await expect(allow(next)).toBeEnabled()
    await expect
      .poll(async () => {
        const state = await a.edge.status()
        return state?.runningTurns === 2 && state.waitingRecords === 0
      })
      .toBe(true)
    const previous = await probe(next, first)
    await editor(next).fill(draft)
    const openEarlier = async () => {
      const firstGroup = old.locator('.na-segment-toggle').first()
      if ((await firstGroup.getAttribute('aria-expanded')) === 'false') await firstGroup.click()
      await old.locator('button.na-tool-main').first().click()
      await expect(old.locator('.na-detail-fields')).toContainText('fixture-history-output-native3')
    }
    await openEarlier()
    const reads = async () => (await readFile(join(a.agent.dir, 'state', 'reads'), 'utf8')).length
    const readCount = await reads()
    const previousSeq = latest()
    await center.freeze()
    await expect(old.locator('.na-detail-fields')).toHaveCount(0)
    await writeFile(join(a.agent.dir, 'repair'), '')
    await expect
      .poll(async () => {
        const state = await a.edge.status()
        return state?.runningTurns === 1 && state.waitingRecords >= 2
      })
      .toBe(true)
    const dirty = (await a.edge.status())!.waitingRecords
    await center.repair()
    await expect
      .poll(
        async () => {
          const state = await a.edge.status()
          return state?.link === 'online' && !state.recovering && state.waitingRecords === 0
        },
        { timeout: 45000 },
      )
      .toBe(true)
    await expect(sibling.getByText(afterRepair, { exact: true })).toHaveCount(1)
    expect(latest() - previousSeq).toBe(dirty)
    const replay = center.sql(
      `SELECT seq FROM record_receipt WHERE session_id='${side}' AND seq>${previousSeq} AND rejection IS NULL AND NOT gap_before ORDER BY seq`,
    )
    expect(replay.split('\n').map(Number)).toEqual(
      Array.from({ length: dirty }, (_, i) => previousSeq + i + 1),
    )
    await expect(allow(next)).toBeEnabled()
    await expect(editor(next)).toHaveValue(draft)
    await checkPreviousEpoch(next, first, previous)
    expect(await reads()).toBe(readCount)
    await expect(old.locator('.na-detail-fields')).toHaveCount(0)
    expect(center.sql("SELECT count(*) FROM approval WHERE status='pending'")).toBe('1')
    await allow(next).click()
    await expect(next.getByText(repairedApproval, { exact: true })).toHaveCount(1)
    await expect(editor(next)).toHaveValue(draft)
    await prompt(next, '修复后继续')
    await expect(next.getByText(continued, { exact: true })).toHaveCount(1)
    await prompt(sibling, '修复后继续')
    await expect(sibling.getByText(continued, { exact: true })).toHaveCount(1)
    await expect
      .poll(async () => {
        const state = await a.edge.status()
        return state?.runningTurns === 0 && state.waitingRecords === 0
      })
      .toBe(true)
    expect(original() === native).toBe(true)
    expect(
      center.sql(
        `SELECT number FROM turn WHERE session_id='${side}' AND status='completed' ORDER BY number`,
      ),
    ).toBe('1\n2\n3')
    expect(center.sql("SELECT count(*) FROM approval WHERE status='answered'")).toBe('4')
    await openEarlier()
    expect(await reads()).toBe(readCount + 1)
    await old.keyboard.press('Escape')
  })
}

if (process.env['NA_TEST_UPGRADE'] === '1') {
  test('S26 至 S30 真实首版的两台机器、旧队列、切回、向前修复和未刷新页面', async () => {
    test.setTimeout(300000)
    const old = process.env['OLD_BUILD_DIR']
    if (!old) throw new Error('Missing OLD_BUILD_DIR')
    const undo: Cleanup = []
    const errors: unknown[] = []
    try {
      await exercise(old, undo)
    } catch (error) {
      errors.push(error)
    } finally {
      for (const stop of undo.reverse()) await stop().catch((err: unknown) => errors.push(err))
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Upgrade or cleanup failed')
  })
}

// 反向切回时，收到了可以解析的旧数据也不能继续写。普通测试不依赖旧版产物。
for (const missing of ['订阅', '历史']) {
  test(`S30 新网页遇到缺少版本回显的${missing}时保留草稿并停用操作`, async ({ page }) => {
    const root = fileURLToPath(new URL('../dist/browser/web/', import.meta.url))
    const at = '2026-12-10T12:00:00Z'
    const options = { current: 'std', choices: [{ value: 'std', label: 'Standard' }] }
    const session: Session = {
      id: 's',
      projectId: 'p',
      title: '切回测试',
      agent: 'codex',
      currentTurn: null,
      createdAt: at,
      updatedAt: at,
      options: { model: options, effort: options, mode: options },
      chosenOptions: {},
    }
    const version = { view: 2, epoch: 'current', revision: '1' }
    const index = (await readFile(join(root, 'index.html'), 'utf8')).replace(
      '<head>',
      '<head><base href="/">',
    )
    await page.addInitScript(() => {
      localStorage.setItem('nerveagents:/:scope', '1')
      localStorage.setItem('nerveagents:/:language', 'zh')
    })
    let requests = 0,
      sockets = 0,
      reverted = false
    let disconnect!: () => Promise<void>
    await page.routeWebSocket(/\/api\/ws\?view=2$/, (ws) => {
      sockets++
      disconnect = () => ws.close()
      ws.onMessage((raw) => {
        if (JSON.parse(String(raw)).type === 'subscribe')
          ws.send(
            JSON.stringify({
              type: 'subscribed',
              session,
              ...(reverted && missing === '订阅' ? {} : version),
            }),
          )
      })
    })
    await page.route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      if (req.method() !== 'GET') requests++
      if (url.origin !== 'http://upgrade.test') return route.abort()
      if (path === '/sessions/s') return route.fulfill({ contentType: 'text/html', body: index })
      if (/^\/assets\/[\w.-]+\.(js|css)$/.test(path))
        return route.fulfill({ path: join(root, path) })
      if (path === '/api/me')
        return route.fulfill({ json: { serverVersion: '0.1.1', edgeVersion: '0.1.1' } })
      if (path === '/api/projects/p')
        return route.fulfill({ json: { id: 'p', name: 'Test', path: '/web', machineId: 'm' } })
      if (path === '/api/machines/m')
        return route.fulfill({
          json: {
            id: 'm',
            name: 'Linux',
            status: 'online',
            agents: [],
            os: null,
            edgeVersion: '0.1.1',
            lastSeenAt: null,
          },
        })
      if (path === '/api/sessions/s') return route.fulfill({ json: session })
      if (path === '/api/sessions/s/records' || path === '/api/sessions/s/approvals/pending') {
        if (url.searchParams.get('view') !== '2') return route.abort()
        if (reverted && missing === '历史' && path.endsWith('/records'))
          return route.fulfill({ json: { records: [], hasMore: false } })
        return route.fulfill({
          json: {
            ...version,
            records: [],
            turns: [],
            segments: [],
            page: { hasBefore: false, hasAfter: false },
          },
        })
      }
      return route.abort()
    })
    await page.clock.install()
    await page.goto('http://upgrade.test/sessions/s')
    await editor(page).fill(draft)
    await expect(button(page, '发送')).toBeEnabled()
    reverted = true
    await disconnect()
    await expect(page.getByText('网页与中心版本不匹配，请保留草稿后刷新')).toBeVisible()
    await expect(editor(page)).toHaveValue(draft)
    await expect(button(page, '发送')).toBeDisabled()
    await page.clock.fastForward(65_000)
    expect(sockets).toBe(2)
    expect(requests).toBe(0)
  })
}
