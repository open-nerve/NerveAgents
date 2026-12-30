import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test, type Page } from '@playwright/test'
import type { RecordPage } from '@nerveagents/protocol'
import { fakeAgent, type Step } from '../../edge/test/fake-agent/scenario.js'
import type { Proxy } from '../helpers/flaky-proxy.js'
import { startCenter } from './center.js'
import { install } from './install.js'

type Center = Awaited<ReturnType<typeof startCenter>>
type Agent = Awaited<ReturnType<typeof fakeAgent>>
const prompt = '请检查项目中的示例文件'
const progress = '准备核对示例。'
const tool = '检查文件'
const beforeCut = '已读取示例。'
const duringCut = '核对完毕。'
const conclusion = '示例符合预期。'

const steps: Step[] = [
  { do: 'message', id: 'm1', parts: [progress] },
  { do: 'tool', kind: 'execute', id: 'check', titles: [tool] },
  { do: 'gate', file: 'ask' },
  { do: 'permission', toolId: 'check', title: tool },
  { do: 'gate', file: 'read' },
  { do: 'message', id: 'm2', parts: [beforeCut] },
  { do: 'tool', kind: 'execute', id: 'compare', titles: ['比对文件'], status: 'completed' },
  { do: 'gate', file: 'finish' },
  { do: 'message', id: 'm3', parts: [duringCut] },
  { do: 'message', id: 'm4', parts: [conclusion] },
]

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const visible = (page: Page, text: string) =>
  expect(page.getByText(text, { exact: true })).toBeVisible()
const release = (agent: Agent, file: string) => writeFile(join(agent.dir, file), '')

async function signIn(page: Page, center: Center) {
  // Playwright 的 fill 错误里会有填入的值
  try {
    await page.getByLabel('密码', { exact: true }).fill(center.password)
  } catch {
    throw new Error('cannot fill the login form')
  }
  await button(page, '登录').click()
  await button(page, '我知道了').click()
  await visible(page, '已连接')
}

async function enroll(page: Page, center: Center, agent: Agent, home: string) {
  await button(page, '添加机器').click()
  const command = await page.getByLabel('安装命令', { exact: true }).textContent()
  if (!command) throw new Error('no install command')
  return install({
    home,
    cert: center.cert,
    proxyUrl: center.proxyUrl,
    command,
    agent: {
      scenario: agent.env['FAKE_AGENT_SCENARIO']!,
      state: agent.env['FAKE_AGENT_STATE']!,
    },
  })
}

async function startSession(page: Page, project: string) {
  await visible(page, '机器已接入')
  await button(page, '完成').click()
  await visible(page, '在线')
  await visible(page, '0.179.0')
  await visible(page, '已登录')
  await page.locator('a[href*="/machines/"]').click()
  await mkdir(project)
  await button(page, '添加项目').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill(project)
  await dialog.getByRole('button', { name: '添加项目' }).click()
  await page.locator('a[href*="/projects/"]').click()
  await button(page, '新建会话').click()
  await dialog.getByRole('combobox', { name: '模型' }).selectOption('fake-small')
  await dialog.getByRole('combobox', { name: '强度' }).selectOption('high')
  await button(page, '创建').click()
  await page.waitForURL('**/sessions/*')
  await visible(page, '可以发送消息')
}

async function sentTwice(link: Proxy) {
  const command = link.passed('center', 'command').find((m) => m.kind === 'prompt')
  if (!command) throw new Error('missing prompt')
  const results = () =>
    link.passed('edge', 'command_result').filter((m) => m.commandId === command.commandId)
  await expect.poll(() => results().length).toBe(2)
  expect(results()[0]?.ok).toBe(true)
  expect(results()[1]).toEqual(results()[0])
}

async function approve(other: Page, link: Proxy, agent: Agent, loseAck: boolean) {
  await visible(other, progress)
  await expect(other.getByRole('status').filter({ hasText: 'Codex 正在处理' })).toContainText(tool)
  await release(agent, 'ask')
  const allow = other.getByRole('button', { name: /允许一次/ })
  await expect(allow).toBeEnabled()
  if (loseAck) {
    await sentTwice(link)
    link.cut()
    await visible(other, '机器离线，状态未知')
    await expect(allow).toBeDisabled()
    link.restore()
    await expect(allow).toBeEnabled()
  }
  await allow.click()
  await expect(other.getByText('已回答', { exact: false })).toBeVisible()
  await expect(allow).toHaveCount(0)
  // 审批的确认先到，下一次要切掉的是 m2 的确认
  await expect
    .poll(() => {
      const answer = uploads(link).find((r) => r.kind === 'approval_resolved')
      return (
        answer !== undefined &&
        link.passed('center', 'records_ack').some((m) => m.ackedSeq >= answer.seq)
      )
    })
    .toBe(true)
}

const uploads = (link: Proxy) => link.passed('edge', 'records').flatMap((m) => m.records)
const readings = (link: Proxy) =>
  uploads(link).filter((r) => r.kind === 'agent_message' && r.nativeId === 'm2')

async function disconnect(page: Page, agent: Agent, link: Proxy, loseAck: boolean) {
  const cut = loseAck
    ? link.cutBefore('center', 'records_ack')
    : link.cutAfter('center', 'records_ack')
  await release(agent, 'read')
  await cut
  await visible(page, '机器离线，状态未知')
  await visible(page, beforeCut)
  expect(readings(link)).toHaveLength(1)
  await release(agent, 'finish')
  await expect
    .poll(async () =>
      (await agent.log()).some((x) => x.kind === 'reply' && x.method === 'session/prompt'),
    )
    .toBe(true)
  expect(uploads(link).some((r) => r.kind === 'turn_end')).toBe(false)
  await expect(page.getByText(conclusion)).toHaveCount(0)
  link.restore()
  await visible(page, '可以发送消息')
  await expect
    .poll(() => {
      const end = uploads(link).find((r) => r.kind === 'turn_end')
      return (
        end !== undefined &&
        link.passed('center', 'records_ack').some((m) => m.ackedSeq === end.seq)
      )
    })
    .toBe(true)
  if (loseAck) {
    expect(readings(link)).toHaveLength(2)
    expect(readings(link)[1]).toEqual(readings(link)[0])
  }
}

async function checkHistory(page: Page, center: Center) {
  for (const text of [prompt, progress, beforeCut, duringCut, conclusion]) await visible(page, text)
  await expect(page.getByText('已回答', { exact: false })).toBeVisible()
  const id = new URL(page.url()).pathname.split('/').at(-1)!
  const response = await page.request.get(center.url + '/api/sessions/' + id + '/records')
  expect(response.status()).toBe(200)
  const history = (await response.json()) as RecordPage
  expect(history.hasMore).toBe(false)
  expect(history.records).toMatchObject([
    { kind: 'user_message', body: { text: prompt } },
    { kind: 'agent_message', body: { text: progress } },
    { kind: 'approval', body: { state: { status: 'answered', optionId: 'yes' } } },
    ...[beforeCut, duringCut, conclusion].map((text) => ({
      kind: 'agent_message',
      body: { text },
    })),
    { kind: 'turn_end', body: { reason: 'completed' } },
  ])
  expect(new Set(history.records.map((r) => r.turnId)).size).toBe(1)
  const rows = page.locator('[data-record-id]')
  await expect(rows).toHaveCount(history.records.length)
  for (const [index, record] of history.records.entries()) {
    await expect(rows.nth(index)).toHaveAttribute('data-record-id', String(record.id))
  }
  const final = rows.filter({ hasText: '最终结论' })
  await expect(final).toHaveCount(1)
  await expect(final).toContainText(conclusion)
  await expect(rows.last()).toContainText('回合完成')
  return history
}

async function checkAgent(agent: Agent, project: string) {
  const log = await agent.log()
  const opened = log.filter((x) => x.kind === 'request' && x.method === 'session/new')
  expect(opened.map((x) => x.params)).toMatchObject([{ cwd: project }])
  const prompts = log.filter((x) => x.kind === 'request' && x.method === 'session/prompt')
  expect(prompts).toHaveLength(1)
  expect(prompts[0]!.offered?.find((o) => o.category === 'model')?.currentValue).toBe('fake-small')
  expect(prompts[0]!.offered?.find((o) => o.category === 'thought_level')?.currentValue).toBe(
    'high',
  )
  expect(
    log
      .filter((x) => x.kind === 'response' && x.method === 'session/request_permission')
      .map((x) => x.result),
  ).toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }])
}

export async function journey(path: string, fault: 'offline' | 'lost-ack') {
  const loseAck = fault === 'lost-ack'
  const clean: (() => Promise<void>)[] = []
  const issues: unknown[] = []
  // 浏览器运行器被终止时不会等待异步清理。只清理本例新建的两个目录。
  function privateDir(dir: string, release: () => Promise<void>) {
    const clear = () => rmSync(dir, { recursive: true, force: true })
    process.once('exit', clear)
    clean.push(async () => {
      await release()
      process.off('exit', clear)
    })
  }
  try {
    const center = await startCenter(path, (error) => issues.push(error))
    clean.push(center.close)
    // 启停 Docker 容器会改变本机网卡。等两个容器就绪后再启动浏览器，卸载网卡之前先关浏览器。
    const browser = await chromium.launch()
    clean.push(() => browser.close())
    const { link } = center
    const home = await mkdtemp(join(tmpdir(), 'nerveagents-browser-'))
    const project = join(home, '测试 项目')
    privateDir(home, () => rm(home, { recursive: true, force: true }))
    const agent = await fakeAgent({ byPrompt: { [prompt]: steps } })
    privateDir(agent.dir, agent.cleanup)
    async function login() {
      // Docker 变更网卡时 Chromium 可能在首个 GET 收到响应前转到内部错误页。
      // 只在这时重新打开一次，用新窗口避免和错误页的导航竞争。不重试登录或任何操作。
      for (let attempt = 0; ; attempt++) {
        const page = await browser.newPage({ locale: 'zh-CN', ignoreHTTPSErrors: true })
        page.on('pageerror', () => issues.push(new Error('uncaught page error')))
        try {
          await page.goto(center.url + '/', { waitUntil: 'commit' })
        } catch (error) {
          if (
            attempt ||
            !(error instanceof Error) ||
            !error.message.includes('net::ERR_NETWORK_CHANGED')
          )
            throw error
          await page.close()
          continue
        }
        clean.push(() => page.close())
        await signIn(page, center)
        return page
      }
    }

    const page = await test.step('第一台电脑登录', login)
    const edge = await test.step('从网页接入机器', () => enroll(page, center, agent, home))
    const stop = async () => {
      link.leaving('edge')
      await edge.stop()
    }
    clean.push(stop)
    await test.step('创建项目、选模型和强度、派活', async () => {
      await startSession(page, project)
      const input = page.getByRole('textbox', { name: '消息', exact: true })
      await input.fill(prompt)
      if (loseAck) link.repeatPrompt()
      await input.press('Enter')
      await visible(page, progress)
    })
    const other = await test.step('第二台电脑独立登录、观察和审批', async () => {
      const other = await login()
      await other.goto(page.url())
      await approve(other, link, agent, loseAck)
      return other
    })
    await test.step('让机器断网，等任务完成再恢复', () => disconnect(page, agent, link, loseAck))
    await test.step('核对两份历史和实际执行次数，停机后重新打开', async () => {
      const before = await checkHistory(page, center)
      expect(await checkHistory(other, center)).toEqual(before)
      await stop()
      clean.splice(clean.indexOf(stop), 1)
      await visible(page, '机器离线，状态未知')
      // 机器离线时也能从中心读历史。首个历史请求在浏览器端遇到一次断网。
      let failedRead = false
      if (loseAck)
        await other.route(
          '**/api/sessions/*/records',
          async (route) => {
            failedRead = true
            await route.abort('internetdisconnected')
          },
          { times: 1 },
        )
      await other.reload()
      await visible(other, '机器离线，状态未知')
      expect(await checkHistory(other, center)).toEqual(before)
      expect(failedRead).toBe(loseAck)
      await checkAgent(agent, project)
      expect(link.waiting()).toEqual([])
      expect(link.ends).toEqual([])
    })
  } catch (error) {
    issues.unshift(error)
  } finally {
    for (const undo of clean.reverse()) await undo().catch((error: Error) => issues.push(error))
  }
  if (issues.length === 1) throw issues[0]
  if (issues.length) throw new AggregateError(issues, 'browser, proxy or cleanup failed')
}
