import { randomUUID } from 'node:crypto'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { activeGeneration } from '../edge-helpers.js'
import { runEdge } from '../../src/edge.js'
import * as recovery from '../../src/recovery.js'
import { openCommandStore } from '../../src/store/commands.js'
import { openRunningTurns } from '../../src/store/running-turns.js'
import { openSpool } from '../../src/store/spool.js'
import {
  cleanup as closeCenters,
  memoryLog,
  soon,
  startCenter,
  watchSockets,
} from '../link/helpers.js'
import { cleanup, tempDir } from '../store/helpers.js'
import { expectLegacyUpload, machineSnapshot, writeLegacyMachine } from './upgrade-cases.js'

afterEach(async () => {
  vi.unstubAllEnvs()
  try {
    await closeCenters()
  } finally {
    await cleanup()
  }
})

async function setup() {
  const dir = await tempDir()
  const home = join(dir, 'edge')
  vi.stubEnv('HOME', dir)
  vi.stubEnv('NERVEAGENTS_HOME', home)
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'config'))
  vi.stubEnv('CODEX_HOME', join(dir, 'codex'))
  const center = await startCenter()
  const absent = join(dir, 'no-cli')
  const config = {
    home,
    machineId: 'm1',
    serverUrl: center.url,
    credential: randomUUID(),
    allowedRoots: [home],
    insecure: true,
    idleMinutes: 10,
    codex: { cliPath: absent, adapterCommand: [absent] },
  }
  const other = await writeLegacyMachine(home, 'm2')
  const original = await machineSnapshot(other)
  return {
    center,
    config,
    checkOther: async () => expect(await machineSnapshot(other)).toEqual(original),
  }
}

it('旧队列只确认到审批答复时，重开仍保留未确认结尾、未完成指令和恢复标记', async () => {
  const { config, checkOther } = await setup()
  const root = await writeLegacyMachine(config.home, config.machineId)
  const queue = join(root, 'spool')
  const commands = join(root, 'commands')
  await (await openSpool(queue)).ack('tail', 14)
  await (await openCommandStore(commands)).ack('started')

  const spool = await openSpool(queue)
  expect(spool.damaged).toEqual([])
  expect(spool.pending('tail')).toMatchObject([{ seq: 15, turnId: 'closed', kind: 'turn_end' }])
  expect(spool.lastEndedTurn('live')).toBe('previous')
  expect(spool.lastEndedTurn('synced')).toBe('done')
  const stored = await openCommandStore(commands)
  expect(stored.interrupted()).toEqual([{ commandId: 'started', turnId: 'open' }])
  expect(await stored.begin('started', 'open')).toBe(false)
  expect(await stored.begin('finished')).toBe(false)
  const turns = await openRunningTurns(join(root, 'turns'))
  expect(turns.all()).toMatchObject([
    {
      sessionId: 'live',
      turnId: 'open',
      nativeSessionId: 'active-m1',
      lastSeq: 5,
      pendingApprovals: ['waiting'],
      nativeIds: [{ nativeId: 'fragment' }],
    },
  ])
  await checkOther()
})

it('旧根恢复后丢失确认，再次启动按原序补传且不重复收尾', async () => {
  const { config, center, checkOther } = await setup()
  const original = await writeLegacyMachine(config.home, config.machineId)
  const root = join(original, 'v2')
  let unconfirmed: ReturnType<typeof expectLegacyUpload> | undefined
  for (const confirm of [false, true]) {
    const edge = await runEdge(config, {
      generation: await activeGeneration(config),
      log: memoryLog().log,
    })
    try {
      const peer = await center.online()
      peer.send({ type: 'commands_pending', commandIds: ['started', 'finished', 'unseen'] })
      await peer.heard('commands_state')
      const uploaded = expectLegacyUpload(peer.received, config.machineId)
      if (confirm) expect(uploaded, '补发包含原始时间和内容').toEqual(unconfirmed)
      else unconfirmed = uploaded
      expect(edge.status().damaged).toEqual({ spool: 0, commands: 0, turns: 0 })
      if (confirm) {
        peer.send({ type: 'command_result_ack', commandId: 'started' })
        peer.send({ type: 'command_result_ack', commandId: 'finished' })
        peer.send({ type: 'records_ack', sessionId: 'tail', ackedSeq: 15 })
        peer.send({ type: 'records_ack', sessionId: 'live', ackedSeq: 10 })
        await vi.waitFor(() => expect(edge.status().waitingRecords).toBe(0), soon)
      } else {
        peer.cut()
      }
    } finally {
      await edge.stop()
    }
    expect(await readdir(join(root, 'turns'))).toEqual([])
    expect((await readdir(join(root, 'commands'))).sort()).toEqual(
      confirm ? [] : ['finished.json', 'started.json'],
    )
    await checkOther()
  }

  // 不给中心的进度作提示，让本机自己决定三个会话的下一号。
  const spool = await openSpool(join(root, 'spool'))
  expect(spool.pendingCount()).toBe(0)
  const next = {
    kind: 'turn_end',
    turnId: 'next',
    at: '2026-12-29T00:00:00.000Z',
    body: { reason: 'completed' },
  } as const
  expect(await spool.append('live', next)).toBe(11)
  expect(await spool.append('tail', next)).toBe(16)
  expect(await spool.append('synced', next)).toBe(26)
  await checkOther()
}, 30_000)

it('生效根的私有普通文件阻止旧入口原地降级，启动失败前不恢复也不连接', async () => {
  const { config } = await setup()
  const root = join(config.home, 'machines', config.machineId)
  // 直接布置交换后的布局，只把新版待发文件当作必须保留的字节。
  await writeLegacyMachine(config.home, 'protected')
  await mkdir(join(root, 'v2', 'spool'), { recursive: true, mode: 0o700 })
  await writeFile(join(root, 'v2', 'spool', 'live.jsonl'), '新增待发记录', { mode: 0o600 })
  await writeFile(join(root, 'spool'), '', { mode: 0o600 })
  const machines = join(config.home, 'machines')
  const before = await machineSnapshot(machines)
  const recover = vi.spyOn(recovery, 'recover')
  const sockets = watchSockets()
  try {
    await expect(activeGeneration(config)).rejects.toMatchObject({ code: 'storage_error' })
    expect(recover).not.toHaveBeenCalled()
    expect(sockets.all).toHaveLength(0)
    expect(await machineSnapshot(machines)).toEqual(before)
  } finally {
    recover.mockRestore()
    sockets.stop()
  }
})
