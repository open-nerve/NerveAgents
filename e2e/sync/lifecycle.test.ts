// 设计第 13 节的“接入和生命周期”，一行一个测试
import { readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, vi } from 'vitest'
import { adaptersOf } from '../../edge/test/driver/helpers.js'
import { gate, NEVER, say, stateDir, writeHome } from '../../edge/test/edge-helpers.js'
import { patient, refusal } from '../helpers/api.js'
import { scene, work, type Options, type Stack } from '../helpers/stack.js'

const connections = (s: Stack) =>
  s.link
    .trace()
    .split('\n')
    .filter((line) => line.endsWith('  connected')).length

/** 等到边缘程序连不上，说的是这个状态 */
const gaveUp = (s: Stack, state: string, edge = s.edge) =>
  vi.waitFor(() => {
    const line = edge.logs().find((line) => line['state'] === state)
    if (!line) throw new Error(`the edge program is not ${state}`)
    return line
  }, patient)

/** 平时断了一秒左右就会再连。这么久都没有，就是不连了 */
const RETRIED = 4000

/** 握手被拒绝一次。哪一边先断开都行 */
const rejected = (reason: string, state: string): Options => ({
  warnings: [
    `a machine cannot connect: rejected: ${reason}`,
    `not connected to the center: ${state}`,
  ],
  ends: [expect.stringMatching(/^closed by the (edge \(1006\)|center \(1008\))$/)],
})

scene('接入码：正常使用、过期、重复使用、已作废', {}, async ({ api, machineId, sql }) => {
  // 第一个已经给边缘程序用掉了，它连上了
  const [used] = (await api.codes()).items
  expect(used?.status).toBe('used')
  expect(await api.machine(machineId)).toMatchObject({
    ...{ name: 'e2e', status: 'online', edgeVersion: expect.any(String) as string },
    os: { platform: process.platform, arch: process.arch },
    agents: [{ kind: 'codex', installed: true, signedIn: true }],
  })

  const good = await api.createCode()
  const enrolled = await api.enroll(good.code)
  expect(enrolled.machineId).not.toBe(machineId)
  expect(await refusal(api.enroll(good.code))).toMatchObject({ code: 'enroll_code_used' })

  const old = await api.createCode()
  await sql(
    `UPDATE enroll_code SET expires_at = now() - interval '1 second' WHERE id = '${old.id}'`,
  )
  expect(await refusal(api.enroll(old.code))).toMatchObject({ code: 'enroll_code_expired' })

  const unwanted = await api.createCode()
  await api.revokeCode(unwanted.id)
  expect(await refusal(api.enroll(unwanted.code))).toMatchObject({ code: 'enroll_code_revoked' })

  const machines = await sql(`SELECT to_json(id) FROM machine ORDER BY created_at`)
  expect(machines).toEqual([machineId, enrolled.machineId])
  const status = Object.fromEntries((await api.codes()).items.map((code) => [code.id, code.status]))
  expect(status).toMatchObject({ [good.id]: 'used', [old.id]: 'expired', [unwanted.id]: 'revoked' })
})

scene('协议版本不匹配的边缘连接', rejected('protocol_mismatch', 'needs_upgrade'), async (s) => {
  await s.stopEdge()
  s.link.changeNext('edge', 'hello', (hello) => ({
    ...hello,
    protocolVersion: hello.protocolVersion + 1,
  }))
  await s.startEdge()
  await s.api.until(s.machineId, 'needs_upgrade')
  expect((await gaveUp(s, 'needs_upgrade'))['problem']).toMatch(/requires protocol version \d+/)
  await sleep(RETRIED)
  expect(connections(s)).toBe(2)

  // 换上对的程序
  await s.stopEdge()
  await s.startEdge()
  await s.api.until(s.machineId, 'online')
})

scene('已移除的机器再连接', rejected('credential_invalid', 'revoked'), async (s) => {
  await s.newSession()
  s.link.cut()
  await s.api.until(s.machineId, 'offline')
  await s.api.removeMachine(s.machineId)
  s.link.restore()
  expect((await gaveUp(s, 'revoked'))['problem']).toMatch(/has been removed/)
  await sleep(RETRIED)
  expect(connections(s)).toBe(2)
  expect(await refusal(s.api.machine(s.machineId))).toMatchObject({ code: 'machine_not_found' })
})

scene('目录不存在或不在允许范围', {}, async ({ api, agent, machineId, sql }) => {
  const add = (path: string) => api.createProject(machineId, path)
  await symlink('/usr', join(agent.dir, 'shortcut'))
  expect(await refusal(add(join(agent.dir, 'nowhere')))).toMatchObject({ code: 'dir_not_found' })
  expect(await refusal(add('/usr'))).toMatchObject({ code: 'dir_not_allowed' })
  expect(await refusal(add(join(agent.dir, 'shortcut')))).toMatchObject({ code: 'dir_not_allowed' })
  expect(await refusal(add(agent.cliPath))).toMatchObject({ code: 'dir_not_a_directory' })
  expect(await add(agent.dir)).toMatchObject({ path: agent.dir })
  expect(await sql(`SELECT to_json(path) FROM project`)).toEqual([agent.dir])
})

scene('CLI 未安装或未登录', {}, async (s) => {
  const { id: projectId } = await s.api.createProject(s.machineId, s.agent.dir)
  const again = async () => {
    await s.stopEdge()
    const before = s.link.passed('edge', 'machine_status').length
    await s.startEdge()
    await vi.waitFor(() => {
      expect(s.link.passed('edge', 'machine_status').length).toBeGreaterThan(before)
    }, patient)
  }
  const signedOut = { auth: { state: 'unauthenticated' } }
  await writeFile(join(s.agent.dir, 'scenario.json'), JSON.stringify(signedOut))
  await again()
  await vi.waitFor(async () => {
    expect((await s.api.machine(s.machineId)).agents).toMatchObject([
      { installed: true, signedIn: false },
    ])
  }, patient)
  expect(await refusal(s.api.createSession(projectId))).toMatchObject({
    code: 'agent_not_signed_in',
  })

  await rm(s.agent.cliPath)
  await again()
  await vi.waitFor(async () => {
    expect((await s.api.machine(s.machineId)).agents).toMatchObject([{ installed: false }])
  }, patient)
  expect(await refusal(s.api.createSession(projectId))).toMatchObject({
    code: 'agent_not_installed',
  })
  expect(await s.sql(`SELECT to_json(id) FROM session`)).toEqual([])
})

scene('CLI 版本低于适配器支持的最低版本', { scenario: { cliVersion: '0.1.0' } }, async (s) => {
  const { agents } = await s.api.machine(s.machineId)
  expect(agents).toMatchObject([{ version: '0.1.0', minVersion: expect.any(String) as string }])
  const { id: projectId } = await s.api.createProject(s.machineId, s.agent.dir)
  expect(await refusal(s.api.createSession(projectId))).toMatchObject({
    code: 'agent_version_too_old',
  })
  expect(await s.sql(`SELECT to_json(id) FROM session`)).toEqual([])
})

scene('机器离线时发指令', {}, async (s) => {
  const { id, projectId } = await s.newSession()
  s.link.cut()
  await s.api.until(s.machineId, 'offline')
  const before = await s.sql(`SELECT to_json(count(*)) FROM command`)
  const began = performance.now()
  for (const asked of [
    () => s.api.prompt(id, '有人在吗'),
    () => s.api.options(projectId),
    () => s.api.createProject(s.machineId, s.agent.dir),
  ]) {
    expect(await refusal(asked())).toMatchObject({ code: 'machine_offline' })
  }
  // 不等指令的 30 秒期限
  expect(performance.now() - began).toBeLessThan(5000)
  expect(await s.sql(`SELECT to_json(count(*)) FROM command`)).toEqual(before)
  expect(await s.api.records(id)).toEqual([])

  s.link.restore()
  await s.api.until(s.machineId, 'online')
  const { turnId } = await s.api.prompt(id, '现在在了吧')
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
})

const endless = {
  turns: [[say('m1', '说到这里'), work('t1'), gate('go'), say('m2', '又说'), work('t2'), NEVER]],
}

/** 中心没有它了，边缘这边也什么都没留下 */
async function forgotten(s: Stack, id: string): Promise<void> {
  await s.api.pushed('session_removed', ({ sessionId }) => sessionId === id)
  expect(await refusal(s.api.session(id))).toMatchObject({ code: 'session_not_found' })
  await vi.waitFor(async () => {
    const left = ['spool', 'turns', 'commands'].map((name) => readdir(stateDir(s.config, name)))
    expect((await Promise.all(left)).flat()).toEqual([])
    expect(await adaptersOf(s.agent)).toEqual([])
    const rows = ['turn', 'record', 'command', 'session_tombstone'].map(
      (table) => `SELECT to_json('${table}'::text) FROM ${table} WHERE session_id = '${id}'`,
    )
    expect(await s.sql(rows.join(' UNION ALL '))).toEqual([])
  }, patient)
}

scene('删除有进行中回合的会话', { scenario: endless }, async (s) => {
  const { id } = await s.newSession()
  await s.api.prompt(id, '开始干活')
  await s.api.shows(id, ['说到这里'])
  await s.api.removeSession(id)
  await forgotten(s, id)
})

scene('机器离线时删除会话，之后机器上线', { scenario: endless }, async (s) => {
  const { id } = await s.newSession()
  await s.api.prompt(id, '开始干活')
  await s.api.shows(id, ['说到这里'])
  s.link.cut()
  await s.api.until(s.machineId, 'offline')
  await s.open('go')
  await vi.waitFor(async () => {
    expect(await readFile(stateDir(s.config, 'spool', `${id}.jsonl`), 'utf8')).toContain('又说')
  }, patient)
  await s.api.removeSession(id)
  expect(await adaptersOf(s.agent)).not.toEqual([])

  s.link.restore()
  // 一连上就把攒着的报上去，这才知道会话没有了
  await vi.waitFor(() => {
    expect(s.link.passed('center', 'session_gone')).toMatchObject([{ sessionId: id }])
  }, patient)
  await forgotten(s, id)
  // 之后再连上，也没有它的记录
  const sent = s.link.passed('edge', 'records').length
  const answered = s.link.passed('edge', 'commands_state').length
  s.link.cut()
  s.link.restore()
  await vi.waitFor(() => {
    expect(s.link.passed('edge', 'commands_state')).toHaveLength(answered + 1)
  }, patient)
  expect(s.link.passed('edge', 'records')).toHaveLength(sent)
})

scene('改密码', { warnings: ['a sign-in is refused: password_incorrect'] }, async (s) => {
  const other = await s.browser(s.password)
  const closed = other.closed()
  const changed = `${s.password}-2`
  await s.api.changePassword(s.password, changed)
  expect(await closed).toBe(4401)
  expect(await refusal(other.me())).toMatchObject({ code: 'unauthorized' })
  await s.api.me()
  expect(await refusal(s.browser(s.password))).toMatchObject({ code: 'password_incorrect' })
  await (await s.browser(changed)).me()
  // 机器不受影响
  const { id } = await s.newSession()
  const { turnId } = await s.api.prompt(id, '还在吗')
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
})

// ---- 表里没有的 ----

const replaced = {
  warnings: ['not connected to the center: replaced'],
  ends: ['closed by the center (4001)'],
}

scene('两个边缘程序用同一份凭证', replaced, async (s) => {
  const first = s.edge
  const home = join(s.agent.dir, 'home-2')
  await writeHome({ ...s.config, home })
  await s.startEdge(home)
  await gaveUp(s, 'replaced', first)
  await s.api.until(s.machineId, 'online')
  await sleep(RETRIED)
  // 要隔五分钟才再连，不会两个顶来顶去
  expect(connections(s)).toBe(2)
  const { id } = await s.newSession()
  const { turnId } = await s.api.prompt(id, '谁来做')
  expect((await s.api.ended(id, turnId)).reason).toBe('completed')
  await s.stopEdge(first)
})
