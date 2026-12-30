import {
  appendFile,
  chmod,
  cp,
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { acquireLock } from '../../src/service/lock.js'
import * as atomic from '../../src/store/exchange.js'
import * as disk from '../../src/store/files.js'
import { activateGeneration, prepareGeneration } from '../../src/store/generation.js'
import { openSpool } from '../../src/store/spool.js'
import { cleanup, tempDir } from '../store/helpers.js'
import { machineSnapshot, writeLegacyMachine } from './upgrade-cases.js'

afterEach(cleanup)

async function setup() {
  const home = await tempDir()
  const parent = join(home, 'machines')
  const root = await writeLegacyMachine(home, 'm1')
  const other = await writeLegacyMachine(home, 'm2')
  const original = await machineSnapshot(root)
  const otherBefore = await machineSnapshot(other)
  const check = async (backup: string) => {
    expect(await machineSnapshot(backup)).toEqual(original)
    expect(await machineSnapshot(other)).toEqual(otherBefore)
  }
  const prepare = (signal = new AbortController().signal) => prepareGeneration(home, 'm1', signal)
  const run = await acquireLock(home)
  onTestFinished(run)
  const start = async () => {
    const prepared = await prepare()
    const unlock = await acquireLock(home, 'manage')
    try {
      return await activateGeneration(prepared)
    } finally {
      await unlock()
    }
  }
  return { parent, root, home, check, prepare, start, record: join(parent, '.generation-m1.json') }
}

it('双锁内一次交换完整根，误启旧入口在恢复前失败，重开只读活动队列', async () => {
  const { home, root, check, prepare, start } = await setup()
  const ready = await prepare()
  expect(ready.waitingRecords).toBe(5)
  await check(root)
  await expect(activateGeneration(ready)).rejects.toThrow()
  await expect(stat(ready.record)).rejects.toMatchObject({ code: 'ENOENT' })
  await check(root)
  const release = await acquireLock(home, 'manage')
  try {
    await activateGeneration(ready)
  } finally {
    await release()
  }
  await check(ready.sibling)
  const before = await machineSnapshot(root)
  await expect(openSpool(join(root, 'spool'))).rejects.toMatchObject({ code: 'storage_error' })
  expect(await machineSnapshot(root)).toEqual(before)
  const active = join(root, 'v2', 'spool')
  await (await openSpool(active)).ack('tail', 14)
  await start()
  expect((await openSpool(active)).pending('tail')).toMatchObject([{ seq: 15, kind: 'turn_end' }])
  await check(ready.sibling)
})

it('回退后原程序继续写入，不能复用过期准备结果', async () => {
  const { root, prepare, start } = await setup()
  const spool = await openSpool(join(root, 'spool'))
  await spool.ack('tail', 13)
  const first = await prepare()
  expect(first.waitingRecords).toBe(4)
  for (const seq of [8, 9]) {
    expect(
      await spool.append('live', {
        kind: 'agent_message',
        nativeId: 'next-' + seq,
        turnId: 'open',
        at: '2026-12-30T00:00:00.000Z',
        body: { text: 'later' },
      }),
    ).toBe(seq)
  }
  const old = await machineSnapshot(root)
  const fresh = await prepare()
  expect(fresh.waitingRecords).toBe(6)
  expect(fresh.sibling).not.toBe(first.sibling)
  expect(await machineSnapshot(root)).toEqual(old)
  await start()
  const active = await openSpool(join(root, 'v2', 'spool'))
  expect(active.pendingCount()).toBe(6)
  expect(active.pending('live').map((x) => x.seq)).toEqual([6, 7, 8, 9])
})

it('交换不可用，保留旧根且不报告就绪', async () => {
  const { root, prepare, check } = await setup()
  vi.spyOn(atomic, 'probeExchange').mockRejectedValue(new Error('unsupported'))
  await expect(prepare()).rejects.toMatchObject({ code: 'storage_error' })
  await check(root)
})

it.each([
  'link',
  'hardlink',
  'mode',
  'partial',
  'version',
  'sequence',
  'foreign',
  'command',
  'turn',
  'approval',
])('不修复不改写损坏的旧根 %s', async (fault) => {
  const { root, prepare } = await setup()
  const spool = join(root, 'spool', 'live.jsonl')
  const mark = join(root, 'turns', 'live.json')
  switch (fault) {
    case 'link':
      await symlink(mark, join(root, 'turns', 'link.json'))
      break
    case 'hardlink':
      await link(mark, join(root, 'turns', 'link.json'))
      break
    case 'mode':
      await chmod(spool, 0o644)
      break
    case 'partial':
      await appendFile(spool, '{')
      break
    case 'version':
      await writeFile(spool, '{"version":2,"next":6}\n')
      break
    case 'sequence':
      await writeFile(spool, (await readFile(spool, 'utf8')).replace('"seq":7', '"seq":6'))
      break
    case 'foreign':
      await mkdir(join(root, 'extra'))
      break
    case 'command':
      await writeFile(
        join(root, 'commands', 'started.json'),
        '{"version":1,"state":"running","result":{}}',
      )
      break
    case 'turn':
      await writeFile(mark, '{}')
      break
    case 'approval':
      await writeFile(
        mark,
        (await readFile(mark, 'utf8')).replace('"waiting"', '"waiting","waiting"'),
      )
      break
  }
  const before = await machineSnapshot(root)
  await expect(prepare()).rejects.toMatchObject({ code: 'storage_error' })
  expect(await machineSnapshot(root)).toEqual(before)
})

const steps = ['complete', 'intent', 'exchange', 'parent', 'active'] as const
type Step = (typeof steps)[number]
// 只计算真实机器根的交换，不计算能力探测；在目标操作前后分别丢失调用结果。
function stopAt(root: string, step: Step, when: 'before' | 'after') {
  let stopped = false
  const exchange = atomic.exchange
  const write = disk.writeWhole
  const sync = disk.syncDir
  let exchanges = 0
  const at = async (name: Step, action: () => Promise<void>) => {
    if (step !== name || stopped) return action()
    stopped = true
    if (when === 'after') await action()
    throw Error('interrupted')
  }
  vi.spyOn(disk, 'writeWhole').mockImplementation(async (path, data) => {
    const action = () => write(path, data)
    if (path.endsWith('/.complete')) return at('complete', action)
    if (path.endsWith('/.generation-m1.json'))
      return at(data.includes('"active"') ? 'active' : 'intent', action)
    await action()
  })
  vi.spyOn(atomic, 'exchange').mockImplementation(async (a, b, locks) => {
    if (a !== root) return exchange(a, b, locks)
    await at('exchange', async () => {
      await exchange(a, b, locks)
      exchanges++
    })
  })
  vi.spyOn(disk, 'syncDir').mockImplementation(async (path) => {
    if (path === join(root, '..') && exchanges > 0) return at('parent', () => sync(path))
    await sync(path)
  })
  return () => exchanges
}
for (const when of ['before', 'after'] as const) {
  it.each(steps)('中止 ' + when + ' %s 后重开两次，实际交换只能发生一次', async (step) => {
    const { root, record, start, check } = await setup()
    const exchanges = stopAt(root, step, when)
    await expect(start()).rejects.toThrow()
    await start()
    await start()
    expect(exchanges()).toBe(1)
    const { generation, phase } = JSON.parse(await readFile(record, 'utf8')) as {
      generation: string
      phase: string
    }
    expect(phase).toBe('active')
    await check(join(root, '..', '.retained-m1-' + generation))
    expect((await openSpool(join(root, 'v2', 'spool'))).pendingCount()).toBe(5)
  })
}

it.each([
  'machineId',
  'generation',
  'phase',
  'source',
  'candidate',
  'original',
  'old root',
  'old command',
  'old approval',
  'old next',
  'new root',
  'new queue',
  'complete',
  'blocker',
])('交换成功尚未同步，重启先拒绝异常 %s 并逐项保持现状', async (fault) => {
  const { root, record, start, parent } = await setup()
  const exchanges = stopAt(root, 'exchange', 'after')
  await expect(start()).rejects.toThrow()
  const saved = JSON.parse(await readFile(record, 'utf8')) as Record<string, string>
  const backup = join(parent, '.retained-m1-' + saved.generation)
  switch (fault) {
    case 'old root':
      await rename(backup, backup + '.kept')
      break
    case 'old command':
      await writeFile(join(backup, 'commands', 'started.json'), '{}')
      break
    case 'old approval': {
      const path = join(backup, 'spool', 'tail.jsonl')
      await writeFile(path, (await readFile(path, 'utf8')).replace('允许一次', '改动'))
      break
    }
    case 'old next':
      await writeFile(
        join(backup, 'spool', 'synced.jsonl'),
        '{"version":1,"next":27,"lastEnd":"done"}\n',
      )
      break
    case 'new root':
      await rename(root, root + '.kept')
      await cp(root + '.kept', root, { recursive: true })
      break
    case 'new queue':
      await writeFile(join(root, 'v2', 'spool', 'live.jsonl'), '')
      break
    case 'complete':
      await rm(join(root, '.complete'))
      break
    case 'blocker':
      await chmod(join(root, 'spool'), 0o644)
      break
    default:
      await writeFile(record, JSON.stringify({ ...saved, [fault]: 'other' }))
  }
  const before = await machineSnapshot(parent)
  for (let i = 0; i < 2; i++) await expect(start()).rejects.toMatchObject({ code: 'storage_error' })
  expect(exchanges()).toBe(1)
  expect(await machineSnapshot(parent)).toEqual(before)
})

it.each(['.complete', 'spool', 'v2', 'v2/commands'])(
  '生效后缺少 %s 时不重建空队列',
  async (file) => {
    const { root, start, parent } = await setup()
    await start()
    await rm(join(root, file), { recursive: true })
    const before = await machineSnapshot(parent)
    await expect(start()).rejects.toMatchObject({ code: 'storage_error' })
    expect(await machineSnapshot(parent)).toEqual(before)
  },
)

it('模拟丢掉未同步的目录交换，按持久化的旧方向继续，不重复应用', async () => {
  const { root, start, parent, record } = await setup()
  stopAt(root, 'parent', 'before')
  await expect(start()).rejects.toThrow()
  vi.restoreAllMocks()
  const { generation } = JSON.parse(await readFile(record, 'utf8')) as { generation: string }
  const backup = join(parent, '.retained-m1-' + generation)
  const old = (await stat(backup)).ino
  await atomic.exchange(root, backup, [])
  const calls = vi.spyOn(atomic, 'exchange')
  await start()
  await start()
  expect(calls.mock.calls.filter(([a]) => a === root)).toHaveLength(1)
  expect((await stat(backup)).ino).toBe(old)
})

it('已生效后重开，报告本机现有待发数并拒绝指向旧根的链接', async () => {
  const { root, prepare, start } = await setup()
  const active = await start()
  const queue = await openSpool(join(active.directory, 'spool'))
  await queue.ack('tail', 14)
  expect((await prepare()).waitingRecords).toBe(3)
  const target = join(root, 'v2', 'commands', 'started.json')
  await link(target, join(root, 'v2', 'commands', 'other.json'))
  await expect(start()).rejects.toMatchObject({ code: 'storage_error' })
})

it('来源校验完毕后原记录又发生变化，禁止交换和写生效记录', async () => {
  const { home, root, record, prepare } = await setup()
  const ready = await prepare()
  await writeFile(join(root, 'spool', 'synced.jsonl'), '{"version":1,"next":30}\n')
  const before = await machineSnapshot(root)
  const release = await acquireLock(home, 'manage')
  onTestFinished(release)
  await expect(activateGeneration(ready)).rejects.toMatchObject({ code: 'storage_error' })
  await expect(stat(record)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await machineSnapshot(root)).toEqual(before)
})

it('在确认来源之前中止，即使随后拿到了维护锁也不能交换', async () => {
  const { home, root, record, prepare, check } = await setup()
  const abort = new AbortController()
  const ready = await prepare(abort.signal)
  abort.abort()
  onTestFinished(await acquireLock(home, 'manage'))
  await expect(activateGeneration(ready)).rejects.toThrow()
  await expect(stat(record)).rejects.toMatchObject({ code: 'ENOENT' })
  await check(root)
})

it.each(['missing session', 'duplicate turn', 'unsafe blocker'])(
  '旧进行中标记或阻挡文件不可信 %s',
  async (fault) => {
    const { root, prepare, start } = await setup()
    if (fault === 'missing session') await rm(join(root, 'spool', 'live.jsonl'))
    if (fault === 'duplicate turn')
      await cp(join(root, 'turns', 'live.json'), join(root, 'turns', 'tail.json'))
    if (fault === 'unsafe blocker') {
      await start()
      await chmod(join(root, 'spool'), 0o400)
    }
    const before = await machineSnapshot(root)
    await expect(prepare()).rejects.toMatchObject({ code: 'storage_error' })
    expect(await machineSnapshot(root)).toEqual(before)
  },
)

it('只剩保护副本时不能按首次安装重建空机器根', async () => {
  const { root, start, record, parent } = await setup()
  await start()
  await rename(root, root + '.kept')
  await rm(record)
  const before = await machineSnapshot(parent)
  await expect(start()).rejects.toMatchObject({ code: 'storage_error' })
  expect(await machineSnapshot(parent)).toEqual(before)
})

it('重启未交换的操作，必须先重新同步外置记录再交换', async () => {
  const { root, start, parent } = await setup()
  stopAt(root, 'exchange', 'before')
  await expect(start()).rejects.toThrow()
  vi.restoreAllMocks()
  const sync = disk.syncDir
  const events: string[] = []
  vi.spyOn(disk, 'syncDir').mockImplementation(async (path) => {
    if (path === parent) events.push('sync')
    await sync(path)
  })
  const exchange = atomic.exchange
  vi.spyOn(atomic, 'exchange').mockImplementation(async (...args) => {
    events.push('exchange')
    await exchange(...args)
  })
  await start()
  expect(events).toEqual(['sync', 'exchange', 'sync'])
})

it.each(['spool/synced.jsonl', 'commands/finished.json', 'turns/live.json'])(
  '旧文件带 UTF-8 BOM 时按实际读取器拒绝 %s，不能吞掉头后再照抄原字节',
  async (file) => {
    const { root, prepare } = await setup()
    const path = join(root, file)
    await writeFile(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await readFile(path)]))
    const before = await machineSnapshot(root)
    await expect(prepare()).rejects.toMatchObject({ code: 'storage_error' })
    expect(await machineSnapshot(root)).toEqual(before)
  },
)

it.each(['empty', 'partial', 'stale', 'duplicate'])(
  '旧标记与序号或运行中的派活存在冲突 %s，不能生效后重用编号',
  async (fault) => {
    const { root, prepare } = await setup()
    const path = join(root, 'spool', 'live.jsonl')
    const [header, first] = (await readFile(path, 'utf8')).split('\n')
    if (fault === 'empty') await writeFile(path, header + '\n')
    if (fault === 'partial') await writeFile(path, [header, first, ''].join('\n'))
    if (fault === 'stale') await writeFile(path, '{"version":1,"next":7}\n')
    if (fault === 'duplicate')
      await cp(join(root, 'commands', 'started.json'), join(root, 'commands', 'second.json'))
    const before = await machineSnapshot(root)
    await expect(prepare()).rejects.toMatchObject({ code: 'storage_error' })
    expect(await machineSnapshot(root)).toEqual(before)
  },
)

it.each([6, 7])('原消息或审批已确认到 %i，保留尚未确认的条目和下一号', async (acked) => {
  const { root, start } = await setup()
  const spool = await openSpool(join(root, 'spool'))
  await spool.ack('live', acked)
  const active = await openSpool(join((await start()).directory, 'spool'))
  expect(active.pending('live')).toEqual(spool.pending('live'))
  expect(
    await active.append('live', {
      kind: 'approval_resolved',
      turnId: 'open',
      at: '2026-12-30T00:00:00.000Z',
      body: { approvalId: 'waiting', outcome: 'expired' },
    }),
  ).toBe(8)
})

it.each(['option', 'turn'])('旧队列的审批答复必须与未确认的卡片一致 %s', async (fault) => {
  const { root, prepare } = await setup()
  const path = join(root, 'spool', 'tail.jsonl')
  const data = (await readFile(path, 'utf8')).split('\n')
  data[2] =
    fault === 'option'
      ? data[2]!.replace('once', 'never-offered')
      : data[2]!.replace('closed', 'wrong')
  await writeFile(path, data.join('\n'))
  const before = await machineSnapshot(root)
  await expect(prepare()).rejects.toMatchObject({ code: 'storage_error' })
  expect(await machineSnapshot(root)).toEqual(before)
})

it('生效后外置记录丢失并换回一份旧根，还能看到保护副本时不重复导入', async () => {
  const { start, root, parent, record, home } = await setup()
  await start()
  await rename(root, root + '.kept')
  await rm(record)
  await writeLegacyMachine(home, 'm1')
  const before = await machineSnapshot(parent)
  await expect(start()).rejects.toMatchObject({ code: 'storage_error' })
  expect(await machineSnapshot(parent)).toEqual(before)
})
