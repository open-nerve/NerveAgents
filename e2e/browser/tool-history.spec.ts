import process from 'node:process'
import { expect, test, type Page } from '@playwright/test'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Step } from '../../edge/test/fake-agent/scenario.js'
import { startSession, workbench, raceAnswer } from './journey.js'

const ask = '核查本轮工具'
const count = 208
const title = 'fixture-history-title'
const input = 'fixture-history-input'
const query = 'fixture-history-query'
const output = 'fixture-history-output'
const error = 'fixture-history-error'

const firstLine = "/bin/bash -lc 'ls -a; head -100 README* | head -120'"
const gitLine = 'git log --oneline -- src/example.ts'
const sensitive = 'runner --password ' + input + ' --check'
const masked = 'runner --password *** --check'
const search = "rg -n 'password|token' config/example.env"
const list = 'ls -a config'
const url = 'https://example.invalid/docs?section=login'
const stdin = 'runner --password-stdin'
// 原值跨过裁剪线。先遮盖再计数，尾部的普通参数才会保留。
const clipped = 'fixture-crop'
const nearLimit = 'runner ' + 'a'.repeat(286) + ' --password '
const longLine = 'printf ' + '𠮷'.repeat(312)
const commands = [
  [firstLine, firstLine],
  [gitLine, gitLine],
  [sensitive, masked],
  ['pwd\n' + input, 'pwd…'],
  [stdin, stdin],
  ['curl ' + url, 'curl ' + url],
  ['PASSWORD=' + input + ' runner', 'PASSWORD=*** runner'],
  [
    "curl -H 'Authorization: Bearer " + input + "' " + url,
    "curl -H 'Authorization: Bearer ***' " + url,
  ],
  [nearLimit + clipped + '-boundary --check', nearLimit + '*** --check'],
  [longLine + ' ' + input, longLine + '…'],
] satisfies [string, string][]
const previews = [...commands.map(([, preview]) => preview), search, list]

const labels = [title, input, output, error, clipped, query]
const has = (data: string) => labels.some((m) => data.includes(m))
const logged = (data: string) => has(data) || previews.some((preview) => data.includes(preview))

function scenario(cwd: string) {
  // 与适配器一致，单独的本地搜索和列目录有专门动作，网页搜索没有命令首行。
  const run = (command: string) => ({ kind: 'execute', command: { cwd, command } })
  const tools = [
    ...commands.map(([command]) => run(command)),
    { kind: 'search', wire: { rawInput: { command: search, cwd, commandAction: 'search' } } },
    { kind: 'read', wire: { rawInput: { command: list, cwd, commandAction: 'listFiles' } } },
  ]
  const steps: Step[] = [{ do: 'message', id: 'begin', parts: ['开始本轮'] }]
  for (let i = 0; i < count; i++) {
    const tool = { do: 'tool' as const, id: 'probe' + i, titles: [title] }
    if (i === tools.length) {
      // 实测首报只有网页类型，搜索内容到结束才收到。两条通知必须归到同一行。
      const web = { type: 'webSearch', id: tool.id }
      steps.push(
        {
          ...tool,
          kind: 'search',
          wire: { rawInput: { ...web, query: '', action: { type: 'other' } } },
        },
        {
          ...tool,
          kind: 'search',
          titles: [],
          wire: {
            status: 'completed',
            rawInput: { ...web, query, action: { type: 'search', queries: [query] } },
          },
        },
      )
    } else steps.push({ ...tool, ...(tools[i] ?? run(sensitive)), status: 'completed' })
    if (i % 32 === 31) steps.push({ do: 'gate', file: 'batch' + i })
  }
  steps.push({ do: 'message', id: 'end', parts: ['长段完成'] })
  return { [ask]: steps }
}
async function send(page: Page, text: string) {
  const box = page.getByRole('textbox', { name: '消息', exact: true })
  await box.fill(text)
  await box.press('Enter')
}
test('S31、S32 超长单段按页展开，巨型详情只到点击页，备份和浏览器没有正文', async () => {
  test.setTimeout(240_000)
  await workbench(
    '/tools',
    scenario,
    async ({ page, link, center, agent, project, login, edge }) => {
      await startSession(page, project)
      const reads = () => link.passed('center', 'tool_detail_read')
      await send(page, ask)
      const batches = () => link.passed('edge', 'records').flatMap((b) => b.records)
      let backlog = 0
      for (let i = 31; i < count; i += 32) {
        await expect
          .poll(() => batches().filter((r) => r.kind === 'tool_call').length, { timeout: 45000 })
          .toBe(i + 1)
        backlog = Math.max(backlog, (await edge.status())!.waitingRecords)
        await writeFile(join(agent.dir, 'batch' + i), '')
      }
      await expect(page.getByText('回合完成', { exact: true })).toBeVisible({ timeout: 45000 })
      const calls = batches().filter((r) => r.kind === 'tool_call')
      expect(calls).toHaveLength(count)
      expect(has(JSON.stringify(batches()))).toBe(false)
      for (const [index, preview] of previews.entries())
        expect(calls[index]?.body.summary.preview === preview, '上传首行 ' + index).toBe(true)
      for (const index of [commands.length, commands.length + 1])
        expect(calls[index]?.body.ref?.itemType).toBe('commandExecution')
      const web = calls[previews.length]?.body
      expect(web?.summary.hint).toBe('web_search')
      expect(web?.summary.preview === undefined).toBe(true)
      expect(web?.ref?.itemType).toBeUndefined()
      const webUpdates = batches()
        .filter((r) => r.kind === 'tool_update')
        .filter((r) => r.body.callKey === web?.callKey)
      expect(webUpdates.some((r) => r.body.summary.status === 'succeeded')).toBe(true)
      for (const { body } of webUpdates) {
        expect(body.summary.hint).toBe('web_search')
        expect(body.summary.preview === undefined).toBe(true)
        expect(body.ref?.itemType).toBeUndefined()
      }
      await expect.poll(async () => (await edge.status())?.waitingRecords).toBe(0)
      const other = await login()
      let leaked = false
      for (const tab of [page, other]) {
        tab.on('console', (m) => {
          if (logged(m.text())) leaked = true
        })
        tab.on('pageerror', (e) => {
          if (logged(e.message)) leaked = true
        })
      }
      let members = 0
      let changes = 0
      const responses: Promise<number>[] = []
      other.on('response', (r) => {
        const path = new URL(r.url()).pathname
        if (!path.includes('/api/sessions/')) return
        if (path.includes('/segments/')) members++
        if (path.endsWith('/changes')) changes++
        responses.push(
          r.body().then(
            (b) => b.length,
            () => 0,
          ),
        )
      })
      const size = async () => (await Promise.all(responses)).reduce((a, b) => a + b, 0)
      const begin = performance.now()
      await other.goto(page.url())
      const group = other.locator('.na-segment-toggle')
      await expect(group).toHaveText('208 次工具调用')
      expect(members).toBe(0)
      const first = Math.round(performance.now() - begin)
      const firstBytes = await size()
      const open = performance.now()
      await group.click()
      const rows = other.locator('.na-tool')
      await expect(rows).toHaveCount(200)
      expect(members).toBe(1)
      const expanded = Math.round(performance.now() - open)
      await other.getByRole('button', { name: '加载后续调用' }).click()
      await expect(rows).toHaveCount(count)
      expect(members).toBe(2)
      expect(reads()).toHaveLength(0)
      const show = rows.first().locator('button.na-tool-main')
      await expect(show).toBeEnabled({ timeout: 3000 })
      await expect(show).toHaveAttribute('aria-expanded', 'false')
      expect(has(await rows.first().innerText())).toBe(false)
      // 未点开时即可阅读普通参数，明确的凭证值只留下占位符。
      for (const [index, preview] of previews.entries()) {
        const button = rows.nth(index).locator('.na-tool-main')
        expect((await button.textContent())?.includes(preview), '页面首行 ' + index).toBe(true)
      }
      await expect(rows.nth(previews.length).locator('.na-tool-main')).toHaveText('访问网页')
      expect(has(await other.locator('body').innerText())).toBe(false)
      expect(reads()).toHaveLength(0)
      expect(has(await rows.nth(1).innerText())).toBe(false)
      const memberBytes = (await size()) - firstBytes
      const clicked = performance.now()
      await show.click()
      const detail = rows.first().locator('.na-detail')
      await expect(show).toHaveAttribute('aria-expanded', 'true')
      await expect(detail.locator('.na-detail-fields')).toBeVisible({ timeout: 13000 })
      await expect(show).toContainText(firstLine)
      expect((await detail.textContent())?.includes(output)).toBe(true)
      expect((await detail.textContent())?.includes('省略')).toBe(true)
      const cold = Math.round(performance.now() - clicked)
      expect(reads()).toHaveLength(1)
      expect(has(await page.locator('body').innerText())).toBe(false)
      await other.keyboard.press('Escape')
      await expect(show).toBeFocused()
      await expect(show).toContainText(firstLine)
      await expect(detail).toHaveCount(0)
      const packets = () => link.passed('edge', 'tool_detail_result')
      const detailBytes = packets()[0]!.bytes
      expect(detailBytes).toBeLessThanOrEqual(256 * 1024)
      expect(detailBytes).toBeGreaterThan(128 * 1024)
      const network = await other.context().newCDPSession(other)
      await network.send('Network.enable')
      await network.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 180,
        downloadThroughput: 128 * 1024,
        uploadThroughput: 128 * 1024,
      })
      const slow = performance.now()
      await show.click()
      await expect(detail.locator('.na-detail-fields')).toBeVisible({ timeout: 13000 })
      const slowMs = Math.round(performance.now() - slow)
      expect(reads()).toHaveLength(2)
      expect(packets()).toHaveLength(2)
      await show.click()
      await expect(show).toHaveAttribute('aria-expanded', 'false')
      await expect(detail).toHaveCount(0)
      await network.detach()
      expect(leaked).toBe(false)
      for (const tab of [page, other]) {
        expect(has(await tab.locator('body').innerText())).toBe(false)
        expect(has(await tab.evaluate(() => JSON.stringify([localStorage, sessionStorage])))).toBe(
          false,
        )
      }
      expect(has(JSON.stringify(link.passed('edge', 'tool_detail_result')))).toBe(false)
      expect(logged(link.trace())).toBe(false)
      expect(center.hasInDump(previews)).toEqual(previews.map(() => true))
      expect(center.hasInDump([...labels, ask])).toEqual([...labels.map(() => false), true])
      const bytes = await size()
      const metrics = {
        first,
        expanded,
        cold,
        firstBytes,
        memberBytes,
        detailBytes,
        slowMs,
        members,
        changes,
        bytes,
        backlog,
        serverKiB: center.memory(),
        edgeKiB: await edge.memory(),
      }
      test.info().annotations.push({ type: '实测', description: JSON.stringify(metrics) })
      process.stdout.write(JSON.stringify(metrics) + '\n')
    },
  )
})

const underLoad = '写入压力测试'
const approval = 'fixture-history-approval'
test('F07 两个读取占满时仍能审批，关闭和换线清理，不在重连时自动读取', async () => {
  test.setTimeout(150_000)
  await workbench(
    '',
    (cwd) => ({
      [ask]: [0, 1, 2].map((i) => ({
        do: 'tool',
        id: 'probe' + i,
        kind: 'execute',
        titles: [title],
        command: { cwd, command: i === 1 ? firstLine : sensitive },
        status: 'completed',
      })),
      [underLoad]: [
        { do: 'permission', title: approval },
        { do: 'message', id: 'done', parts: ['已处理审批'] },
      ],
    }),
    async ({ page, project, agent, login, link, center }) => {
      await startSession(page, project)
      await send(page, ask)
      await expect(page.getByText('回合完成', { exact: true })).toBeVisible()
      const first = await login()
      await first.goto(page.url())
      await first.locator('.na-segment-toggle').click()
      const second = await login()
      await second.goto(first.url())
      await second.locator('.na-segment-toggle').click()
      const show = (tab: Page, n: number) => tab.locator('button.na-tool-main').nth(n)
      const detail = (tab: Page) => tab.locator('.na-tool .na-detail')
      const reads = () => link.passed('center', 'tool_detail_read')
      const cancels = () => link.passed('center', 'tool_detail_cancel')
      const hold = join(agent.dir, 'state', 'hold')
      const seen = async () =>
        (await readFile(join(agent.dir, 'state', 'reads'), 'utf8').catch(() => '')).length
      const probe = async (tab: Page) => {
        const req = await tab.waitForResponse('**/tools/*/detail')
        return req.status()
      }
      await send(page, underLoad)
      const allow = page.getByRole('button', { name: /允许一次/ })
      await expect(allow).toBeEnabled()
      await page.locator('.na-segment-toggle').first().click()
      await expect(show(page, 2)).toBeEnabled()
      await writeFile(hold, '')
      await Promise.all([show(first, 0).click(), show(second, 1).click()])
      await expect.poll(seen, { timeout: 4500 }).toBe(2)
      const result = probe(page)
      await show(page, 2).click()
      await result
      await expect(detail(page)).toContainText('查询繁忙')
      expect(reads()).toHaveLength(2)
      await page.keyboard.press('Escape')
      const start = performance.now()
      await allow.click()
      await expect(page.getByText('已处理审批', { exact: true })).toBeVisible()
      const approveMs = Math.round(performance.now() - start)
      expect(link.passed('edge', 'tool_detail_result')).toHaveLength(0)
      await first.keyboard.press('Escape')
      await expect.poll(() => cancels().length, { timeout: 3000 }).toBe(1)
      expect(reads().some((r) => r.requestId === cancels()[0]?.requestId)).toBe(true)
      link.cut()
      const machine = second.locator('.chat-head .status-badge')
      await expect(machine).toHaveText('离线')
      // 重新加载后没有上一页的内存，只能从 Center 得到首行。
      await first.reload()
      await first.locator('.na-segment-toggle').first().click()
      await expect(show(first, 0)).toContainText(masked)
      expect(has(await first.locator('body').innerText())).toBe(false)
      await expect(show(first, 1)).toContainText(firstLine)
      await expect(show(second, 1)).toContainText(firstLine)
      expect(reads()).toHaveLength(2)
      await expect(detail(second)).toHaveCount(0)
      await show(second, 1).click()
      await expect(detail(second)).toContainText('机器离线')
      await expect(detail(second).getByRole('button')).toHaveCount(0)
      await show(second, 1).click()
      await expect(detail(second)).toHaveCount(0)
      await unlink(hold)
      link.restore()
      await expect(machine).toHaveText('在线')
      // 连接恢复后 Edge 还要重新报告读取能力。等这一条的入口真正就绪。
      await expect(show(second, 1)).toHaveAccessibleName(/展开详情/)
      await expect(show(second, 0)).toContainText(masked)
      expect(has(await second.locator('body').innerText())).toBe(false)
      expect(reads()).toHaveLength(2)
      expect(await seen()).toBe(2)
      await show(second, 1).click()
      await expect(detail(second).locator('.na-detail-fields')).toBeVisible({ timeout: 13000 })
      expect(reads()).toHaveLength(3)
      await second.keyboard.press('Escape')
      expect(await seen()).toBe(3)
      // 已登记的历史查询遇到同一登录从别处撤销。只返回状态码，不把 cookie、正文或错误交给报告。
      await writeFile(hold, '')
      await show(second, 1).click()
      await expect.poll(seen, { timeout: 4500 }).toBe(4)
      const cancelCount = cancels().length
      const out = await second.evaluate(async () => {
        const response = await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' })
        return response.ok
      })
      expect(out).toBe(true)
      await expect.poll(() => cancels().length, { timeout: 4000 }).toBe(cancelCount + 1)
      await expect(detail(second)).toHaveCount(0)
      await unlink(hold)
      expect(reads()).toHaveLength(4)
      expect(has(await second.locator('body').innerText())).toBe(false)
      expect(center.hasInDump([firstLine, masked])).toEqual([true, true])
      expect(center.hasInDump([...labels, approval])).toEqual([...labels.map(() => false), true])
      expect(has(JSON.stringify(link.passed('edge', 'records')))).toBe(false)
      expect(logged(link.trace())).toBe(false)
      expect(has(JSON.stringify(link.passed('edge', 'tool_detail_result')))).toBe(false)
      process.stdout.write(JSON.stringify({ approveMs }) + '\n')
    },
  )
})

test('F06 超过一页的审批段在缺正文时可回答，迟到的旧页不让审批复活', async () => {
  test.setTimeout(240_000)
  await workbench(
    '',
    (cwd) => {
      const steps = scenario(cwd)[ask]
      steps.pop()
      steps.push(
        {
          do: 'tool',
          id: 'verify',
          kind: 'execute',
          titles: [approval],
          command: { cwd, command: sensitive },
        },
        { do: 'permission', toolId: 'verify', title: approval },
        { do: 'tool', id: 'verify', kind: 'execute', titles: [], status: 'completed' },
        { do: 'message', id: 'final', parts: ['合并完成'] },
      )
      return { [ask]: steps }
    },
    async ({ page, login, project, agent, link }) => {
      await startSession(page, project)
      await send(page, ask)
      const batches = () => link.passed('edge', 'records').flatMap((b) => b.records)
      for (let i = 31; i < count; i += 32) {
        await expect
          .poll(() => batches().filter((r) => r.kind === 'tool_call').length, { timeout: 45000 })
          .toBe(i + 1)
        await writeFile(join(agent.dir, 'batch' + i), '')
      }
      const allow = (tab: Page) => tab.getByRole('button', { name: /允许一次/ })
      await expect
        .poll(() => batches().filter((r) => r.kind === 'approval_requested').length, {
          timeout: 20000,
        })
        .toBe(1)
      await expect(allow(page)).toBeEnabled({ timeout: 10000 })
      const other = await login()
      const held = signal()
      const pending = signal()
      const sent = signal()
      // 实际取出服务器旧版本，模拟因字节上限提前截断。两次回答都已提交后才放行。
      await other.route(
        '**/segments/*/records?*',
        async (route) => {
          const response = await route.fetch()
          const data = await response.json()
          expect(data.records.length).toBe(200)
          data.records.length = 100
          data.page.last = data.records[99].recordId
          data.page.hasAfter = true
          pending.resolve()
          await held.promise
          await route.fulfill({ response, json: data })
          sent.resolve()
        },
        { times: 1 },
      )
      await other.goto(page.url())
      try {
        await pending.promise
        await expect(allow(other)).toBeEnabled()
        await expect(other.locator('.na-tool')).toHaveCount(0)
        await raceAnswer(page, other)
        await expect(page.getByText('合并完成', { exact: true })).toBeVisible()
      } finally {
        held.resolve()
      }
      await sent.promise
      const summary = '209 次工具调用 · 1 次审批'
      for (const tab of [page, other]) {
        await expect(tab.getByText('合并完成', { exact: true })).toHaveCount(1)
        await expect(allow(tab)).toHaveCount(0)
        const group = tab.locator('.na-segment-toggle')
        await expect(group).toHaveText(summary)
        await expect(group).toHaveAttribute('aria-expanded', 'false')
        await group.click()
        const more = tab.getByRole('button', { name: '加载后续调用' })
        for (let i = 0; i < 3; i++) {
          await expect(
            more.or(tab.getByRole('heading', { name: '已回答', exact: true })),
          ).toBeVisible()
          if (!(await more.isVisible())) break
          const before = await tab.locator('.na-tool').count()
          await more.click()
          await expect.poll(() => tab.locator('.na-tool').count()).toBeGreaterThan(before)
        }
        await expect(tab.locator('.na-tool')).toHaveCount(209)
        await expect(tab.getByRole('heading', { name: '已回答', exact: true })).toHaveCount(1)
        await expect(allow(tab)).toHaveCount(0)
        await expect(group).toHaveText(summary)
      }
      const answers = link
        .passed('edge', 'records')
        .flatMap((b) => b.records)
        .filter((r) => r.kind === 'approval_resolved')
      expect(new Set(answers.map((r) => r.seq)).size).toBe(1)
    },
  )
})

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((ready) => (resolve = ready))
  return { promise, resolve }
}

test('S01、S02 关掉唯一网页后同名调用倒序结束，断线补传后重开核对各自详情', async () => {
  test.setTimeout(150_000)
  const names = ['alpha', 'beta']
  await workbench(
    '/return',
    (cwd) => {
      const start = (id: string): Step => ({
        do: 'tool',
        id,
        kind: 'execute',
        titles: ['相同操作'],
        command: { cwd, command: 'printf ' + id },
      })
      const done = (id: string): Step => ({
        do: 'tool',
        id,
        kind: 'execute',
        titles: [],
        wire: { status: 'completed', rawOutput: { exit_code: 0 } },
      })
      return {
        [ask]: [
          { do: 'message', id: 'initial', parts: ['先读取文件'] },
          {
            do: 'tool',
            id: 'opening',
            kind: 'read',
            titles: ['读取'],
            command: { cwd, command: 'cat note.txt' },
            wire: { locations: [{ path: join(cwd, 'note.txt') }] },
          },
          done('opening'),
          { do: 'gate', file: 'continue' },
          ...names.map(start),
          ...[...names].reverse().map(done),
          { do: 'message', id: 'last', parts: ['两项检查均已完成'] },
        ],
      }
    },
    async ({ page, link, agent, project, login, edge }) => {
      await startSession(page, project)
      await writeFile(join(project, 'note.txt'), 'example')
      const url = page.url()
      await send(page, ask)
      await expect(page.locator('.na-tool')).toContainText('note.txt')
      await page.close()
      link.cut()
      await writeFile(join(agent.dir, 'continue'), '')
      await expect
        .poll(
          async () => {
            const current = await edge.status()
            return current?.link === 'connecting' && current.runningTurns === 0
              ? current.waitingRecords
              : 0
          },
          { timeout: 30000 },
        )
        .toBeGreaterThan(0)
      link.restore()
      await expect
        .poll(async () => (await edge.status())?.waitingRecords, { timeout: 45000 })
        .toBe(0)
      const tab = await login()
      await tab.goto(url)
      await expect(tab.getByText('回合完成', { exact: true })).toBeVisible()
      await expect(tab.getByText('先读取文件', { exact: true })).toBeVisible()
      await expect(tab.getByText('两项检查均已完成', { exact: true })).toBeVisible()
      const segment = tab.locator('.na-segment-toggle')
      await expect(segment).toHaveText('3 次工具调用')
      await segment.click()
      const rows = tab.locator('.na-tool')
      await expect(rows).toHaveCount(3)
      await expect(rows.first().locator('button.na-tool-main')).toHaveAccessibleName(
        /读取.*note\.txt.*成功/,
      )
      const reads = () => link.passed('center', 'tool_detail_read').length
      expect(reads()).toBe(0)
      for (const [i, name] of names.entries()) {
        const row = rows.nth(i + 1)
        const button = row.locator('button.na-tool-main')
        await expect(button).toHaveAccessibleName(/执行命令.*成功/)
        await expect(button).toContainText('printf ' + name)
        await button.press('Enter')
        await expect(row.locator('.na-detail pre').first()).toHaveText('printf ' + name)
        await expect(rows.locator('.na-detail')).toHaveCount(1)
        await expect(rows.locator('.na-tool-main[aria-expanded="true"]')).toHaveCount(1)
        expect(reads()).toBe(i + 1)
      }
      await tab.keyboard.press('Escape')
      await expect(rows.last().locator('button.na-tool-main')).toBeFocused()
      await expect(rows.locator('.na-detail')).toHaveCount(0)
    },
  )
})
