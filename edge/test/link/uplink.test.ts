import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CommandResult,
  CommandsState,
  EdgeToCenter,
  MachineStatus,
  SessionOptions,
} from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { EdgeError } from '../../src/errors.js'
import { createConnection, type Connection } from '../../src/link/connection.js'
import { createUplink } from '../../src/link/uplink.js'
import { openSpool, type NewRecord, type Spool } from '../../src/store/spool.js'
import { manualClock } from '../session/helpers.js'
import * as files from '../../src/store/files.js'
import { rejectedApproval } from '../store/recovery-cases.js'
import * as store from '../store/helpers.js'
import { gate, tempDir } from '../store/helpers.js'
import * as link from './helpers.js'
import { memoryLog, soon, startCenter } from './helpers.js'

const MiB = 1024 * 1024
/** 记录、标题、实时内容里都有它，日志里不能有 */
const CONTENT = 'what-the-agent-says'

const logs: unknown[] = []

afterEach(async () => {
  await store.cleanup()
  await link.cleanup()
  vi.restoreAllMocks()
  expect(JSON.stringify(logs.splice(0))).not.toContain(CONTENT)
})

const say = (text: string = CONTENT): NewRecord => ({
  ...{ kind: 'agent_message', turnId: 't1', at: '2026-12-28T00:00:00.000Z', nativeId: 'm1' },
  body: { text },
})
const long = say(CONTENT + 'x'.repeat(MiB - 100))
const result = (commandId: string): CommandResult => ({
  type: 'command_result',
  commandId,
  ok: true,
})
const state: CommandsState = { type: 'commands_state', seen: [], running: [], unseen: [] }
const status: MachineStatus = {
  type: 'machine_status',
  os: { platform: 'linux', arch: 'x64', hostname: 'box' },
  agents: [],
}
const options = (current: string): SessionOptions => ({
  model: { current, choices: [{ value: current, label: current }] },
  effort: null,
  mode: null,
})
const ack = (sessionId: string, ackedSeq: number) =>
  ({ type: 'records_ack', sessionId, ackedSeq }) as const

/** 一条消息缩成一行，好比较次序 */
function brief(m: EdgeToCenter): string {
  switch (m.type) {
    case 'records':
      return `${m.sessionId}: ${m.records.map(({ seq }) => seq).join(' ')}`
    case 'live':
      return `live ${m.sessionId} ${m.event.kind === 'message_delta' ? m.event.offset : m.event.kind}`
    case 'session_info':
      return `info ${m.sessionId} ${m.title ?? '-'} ${m.options?.model?.current ?? '-'}`
    case 'command_result':
      return `result ${m.commandId}`
    default:
      return m.type
  }
}

/** 假的连接。堵住之后，交给它的都留在里面，放行一次才写出去 */
function fakeLine() {
  const sent: EdgeToCenter[] = []
  let stuck = false
  let written = gate()
  const line = {
    sent,
    open: true,
    buffered: 0,
    send(m: EdgeToCenter) {
      const text = JSON.stringify(m)
      if (!line.open) return false
      sent.push(parseEdgeToCenter(text))
      if (stuck) line.buffered += Buffer.byteLength(text)
      return true
    },
    drained: () => (line.buffered > 0 ? written.opened : Promise.resolve()),
    block: () => void (stuck = true),
    /** 堵着的都写出去。`free` 之后不再堵 */
    flush(free = false) {
      stuck = !free
      line.buffered = 0
      written.open()
      written = gate()
    },
    /** 从上次问到现在发了什么 */
    news: () => sent.splice(0).map(brief),
    /** 从上次问到现在发了这些，不多也不少。还没有发完就等 */
    async says(...expected: string[]) {
      await vi.waitFor(() => expect(sent.map(brief)).toEqual(expected), soon)
      await idle()
      expect(line.news()).toEqual(expected)
    },
  }
  return line
}

/** 事件循环转几圈。没有别的可等，要看有没有不该有的，才用它 */
async function idle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** 包一层真的暂存 */
type Wrap = (real: Spool) => Partial<Spool>

/** 写盘之前先等 `ready` */
const storingAfter =
  (ready: () => Promise<void>): Wrap =>
  (real) => ({ append: (...args) => ready().then(() => real.append(...args)) })

/** 写好了，还没有返回，等到 `ready` */
const returningAfter =
  (ready: Promise<void>): Wrap =>
  (real) => ({ append: (...args) => real.append(...args).then((seq) => ready.then(() => seq)) })

async function start(
  opts: {
    spool?: Wrap
    rewatch?: (sessionId: string) => void
    isOpen?: (sessionId: string) => boolean
  } = {},
) {
  const real = await openSpool(await tempDir())
  const spool = { ...real, ...opts.spool?.(real) }
  const line = fakeLine()
  const source = Symbol()
  const clock = manualClock()
  const { log, lines } = memoryLog()
  logs.push(lines)
  const open = new Set<string>()
  const rewatched: string[] = []
  const uplink = createUplink({
    connection: line,
    spool,
    rewatch(sessionId) {
      rewatched.push(sessionId)
      opts.rewatch?.(sessionId)
    },
    isOpen: opts.isOpen ?? ((sessionId) => open.has(sessionId)),
    clock,
    log,
  })
  return {
    ...{ uplink, source, spool: real, line, clock, lines, open, rewatched },
    /** 存进去几条 */
    async add(sessionId: string, count = 1, record = say()) {
      for (let i = 0; i < count; i++) await uplink.append(sessionId, record)
    },
    live: (sessionId: string, offset = 0, text = CONTENT) =>
      uplink.live.emit(sessionId, 't1', { kind: 'message_delta', messageId: 'm2', offset, text }),
    /** 断线再连上 */
    again() {
      uplink.offline()
      uplink.online(Symbol())
    },
    seqs: (sessionId: string) => real.pending(sessionId).map(({ seq }) => seq),
  }
}

describe('records', () => {
  it('reports only a saved acknowledgement immediately before this batch', async () => {
    const s = await start()
    s.uplink.online(s.source)
    await s.add('s1')
    s.uplink.acked(ack('s1', 1), s.source)
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]))
    s.line.news()
    await s.add('s1', 2)
    expect(s.line.sent[0]).toHaveProperty('confirmedSeq', 1)
    expect(s.line.sent[1]).not.toHaveProperty('confirmedSeq')
    s.line.news()
    s.again()
    await vi.waitFor(() => expect(s.line.sent[0]).toHaveProperty('confirmedSeq', 1))
    expect(s.line.news()).toEqual(['s1: 2 3'])
  })

  it('does not infer confirmation from a local sequence or an unfinished clear', async () => {
    const s = await start({ spool: () => ({ confirmed: () => 41 }) })
    s.uplink.online(s.source)
    await s.uplink.append('s1', say(), 40)
    expect(s.line.sent).toEqual([])
  })

  it('are stored first, then sent, without waiting for the center', async () => {
    const stored = gate()
    const s = await start({ spool: returningAfter(stored.opened) })
    s.uplink.online(s.source)
    const appended = s.uplink.append('s1', say(), 40)
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([41]))
    await idle()
    expect(s.line.sent).toEqual([])
    stored.open()
    expect(await appended).toBe(41)
    expect(s.line.sent).toEqual([
      { type: 'records', sessionId: 's1', records: [{ ...say(), seq: 41 }] },
    ])
  })

  it('are not sent when they cannot be stored, the error is passed on', async () => {
    const error = new EdgeError('spool_full', 'full')
    const s = await start({ spool: () => ({ append: () => Promise.reject(error) }) })
    s.uplink.online(s.source)
    await expect(s.uplink.append('s1', say())).rejects.toBe(error)
    await idle()
    expect(s.line.sent).toEqual([])
  })

  it('go out at once while nothing waits, without reading the spool', async () => {
    let read = 0
    const s = await start({
      spool: (real) => ({ pending: (...args) => (read++, real.pending(...args)) }),
    })
    s.uplink.online(s.source)
    await s.add('s1', 2)
    await s.add('s2')
    expect(s.line.news()).toEqual(['s1: 1', 's1: 2', 's2: 1'])
    expect(read).toBe(0)
  })

  it('that were appended while offline go out in order after connecting', async () => {
    const s = await start()
    await s.add('s1', 2)
    s.uplink.online(s.source)
    await s.line.says('s1: 1 2')
    await s.add('s1', 2)
    expect(s.line.news()).toEqual(['s1: 3', 's1: 4'])
  })

  it('that are not confirmed, and only those, go out again on the next connection', async () => {
    const s = await start()
    s.uplink.online(s.source)
    await s.add('s1', 4)
    s.uplink.acked(ack('s1', 1), s.source)
    s.uplink.acked(ack('s1', 2), s.source)
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([3, 4]))
    s.line.news()
    s.again()
    await s.line.says('s1: 3 4')
    await s.add('s1')
    expect(s.line.news()).toEqual(['s1: 5'])
    s.again()
    await s.line.says('s1: 3 4 5')
  })

  it('are not sent twice when they are read from the spool before `append` returns', async () => {
    const stored = gate()
    const s = await start({ spool: returningAfter(stored.opened) })
    const appended = s.uplink.append('s1', say())
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([1]))
    s.uplink.online(s.source)
    await s.line.says('s1: 1')
    stored.open()
    await appended
    await idle()
    expect(s.line.news()).toEqual([])
  })

  it('are kept when the connection does not take them any more', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.open = false
    await s.add('s1', 2)
    s.line.open = true
    // 这条连接已经断了，只是还没有人说
    await s.add('s1')
    expect(s.line.news()).toEqual([])
    s.again()
    await s.line.says('s1: 1 2 3')
  })
})

describe('a slow line', () => {
  it('gets one batch at a time', async () => {
    const s = await start()
    await s.add('s1', 10, long)
    s.line.block()
    s.uplink.online(s.source)
    await s.line.says('s1: 1 2 3')
    expect(s.line.buffered).toBeLessThan(4 * MiB)
    s.line.flush()
    await s.line.says('s1: 4 5 6')
    s.line.flush(true)
    await s.line.says('s1: 7 8 9', 's1: 10')
  })

  it('gets new records as long as at most 4 MiB wait, the rest later and in order', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = 4 * MiB
    await s.add('s1')
    expect(s.line.news()).toEqual(['s1: 1'])
    await s.add('s1', 2)
    await s.add('s2')
    await idle()
    expect(s.line.news()).toEqual([])
    s.line.flush()
    await s.line.says('s1: 2 3')
    await s.add('s1')
    s.line.flush(true)
    await s.line.says('s2: 1', 's1: 4')
  })

  it('is shared by the sessions, a batch of each in turn', async () => {
    const s = await start()
    await s.add('big', 7, long)
    await s.add('small', 2)
    await s.add('many', 501)
    s.uplink.online(s.source)
    await vi.waitFor(() => expect(s.line.sent).toHaveLength(6), soon)
    expect(s.line.news().map((text) => text.slice(0, 12))).toEqual([
      ...['big: 1 2 3', 'small: 1 2', 'many: 1 2 3 '],
      ...['big: 4 5 6', 'many: 501', 'big: 7'],
    ])
  })
})

describe('a long backlog', () => {
  it('is read from the spool no further than one batch can go', async () => {
    const read: number[] = []
    const s = await start({
      spool: (real) => ({
        pending(...args) {
          const records = real.pending(...args)
          read.push(records.length)
          return records
        },
      }),
    })
    await s.add('s1', 1100)
    s.uplink.online(s.source)
    const seqs = () => s.line.sent.flatMap((m) => (m.type === 'records' ? m.records : []))
    await vi.waitFor(() => expect(seqs()).toHaveLength(1100), soon)
    // 多读一条，才知道后面还有没有
    expect(read).toEqual([501, 501, 100])
    expect(seqs().map(({ seq }) => seq)).toEqual(s.seqs('s1'))
  })

  it('gives timers and sockets their turn between two batches', async () => {
    const s = await start()
    await s.add('s1', 7, long)
    const order: string[] = []
    const { send } = s.line
    s.line.send = (m) => {
      order.push('batch')
      setTimeout(() => order.push('timer'), 0)
      return send(m)
    }
    s.uplink.online(s.source)
    await vi.waitFor(() => expect(order).toHaveLength(6), soon)
    expect(order).toEqual(['batch', 'timer', 'batch', 'timer', 'batch', 'timer'])
  })

  it('is not sent twice when the connection changes just before a batch', async () => {
    const s = await start()
    await s.add('s1')
    s.uplink.online(s.source)
    // 前一样写完了，下一样还没有交出去
    await new Promise((resolve) => process.nextTick(resolve))
    s.again()
    await s.line.says('s1: 1')
  })
})

describe('a step that fails', () => {
  const failed = {
    level: 'error',
    message: 'a step of the uplink has failed',
    fields: { code: 'internal' },
  }
  const isOpen = (sessionId: string) => {
    if (sessionId === 's1') throw new Error(CONTENT)
    return false
  }

  it('is logged, and the rest goes on', async () => {
    const s = await start({ isOpen })
    s.uplink.info.emit('s1', { title: 'one' })
    s.uplink.info.emit('s2', { title: 'two' })
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = 4 * MiB + 1
    s.uplink.reportInfo()
    s.uplink.send(state)
    s.line.flush(true)
    await s.line.says('info s1 one -', 'info s2 two -', 'commands_state')
    expect(s.lines).toEqual([failed])
    s.uplink.send(result('c1'))
    expect(s.line.news()).toEqual(['result c1'])
  })

  it('is not passed on to the caller when nothing waits', async () => {
    const s = await start({ isOpen })
    s.uplink.info.emit('s1', { title: 'one' })
    s.uplink.info.emit('s2', { title: 'two' })
    s.uplink.online(s.source)
    s.uplink.reportInfo()
    expect(s.line.news()).toEqual(['info s1 one -', 'info s2 two -'])
    expect(s.lines).toEqual([failed])
  })

  it('keeps a successful append and leaves no gap if sending it directly throws', async () => {
    const s = await start()
    s.uplink.online(s.source)
    vi.spyOn(s.line, 'send').mockImplementationOnce(() => {
      throw new Error(CONTENT)
    })
    await expect(s.uplink.append('s1', say())).resolves.toBe(1)
    expect(s.seqs('s1')).toEqual([1])
    expect(s.lines).toEqual([failed])
    await s.add('s1')
    await s.line.says('s1: 1 2')
    s.again()
    await s.line.says('s1: 1 2')
  })

  it.each([
    ['reading', 'pending'],
    ['sending', 'send'],
  ])('leaves no gap and does not go on for ever, when %s records fails', async (_, where) => {
    let broken: string | undefined = where
    let read = 0
    const s = await start({
      spool: (real) => ({
        pending(sessionId, ...args) {
          if (sessionId === 's1') read++
          if (sessionId === 's1' && broken === 'pending') throw new Error(CONTENT)
          return real.pending(sessionId, ...args)
        },
      }),
    })
    const { send } = s.line
    s.line.send = (m) => {
      if (broken === 'send' && brief(m).startsWith('s1: ')) throw new Error(CONTENT)
      return send(m)
    }
    await s.add('s1', 2)
    await s.add('s2', 2)
    s.uplink.online(s.source)
    s.uplink.send(state)
    await s.line.says('s2: 1 2', 'commands_state')
    expect(read).toBe(1)
    await s.add('s1')
    await idle()
    expect(s.line.news()).toEqual([])
    expect(read).toBe(2)
    expect(s.lines).toEqual([failed, failed])
    broken = undefined
    await s.add('s1')
    await s.line.says('s1: 1 2 3 4')
    await s.add('s1')
    expect(s.line.news()).toEqual(['s1: 5'])
    expect(read).toBe(3)
  })
})

describe('a confirmation', () => {
  it('of more than was sent clears nothing', async () => {
    const s = await start()
    await s.add('s1', 4, long)
    s.line.block()
    s.uplink.online(s.source)
    await s.line.says('s1: 1 2 3')
    s.uplink.acked(ack('s1', 1000), s.source)
    await idle()
    expect(s.seqs('s1')).toEqual([1, 2, 3, 4])
    s.line.flush(true)
    await s.line.says('s1: 4')
    expect(await s.uplink.append('s1', say())).toBe(5)
    expect(s.lines).toEqual([
      {
        level: 'warn',
        message: 'the center has confirmed more than was sent',
        fields: { sessionId: 's1', ackedSeq: 1000, sent: 3 },
      },
    ])
  })

  it('that comes twice, late, or for nothing that was sent changes nothing', async () => {
    const s = await start()
    await s.add('s1', 3)
    s.uplink.acked(ack('s1', 3), s.source)
    s.uplink.online(s.source)
    s.uplink.acked(ack('s1', 3), s.source)
    await s.line.says('s1: 1 2 3')
    s.uplink.acked(ack('s1', 2), s.source)
    s.uplink.acked(ack('s1', 2), s.source)
    s.uplink.acked(ack('s1', 1), s.source)
    s.uplink.acked(ack('nobody', 7), s.source)
    s.uplink.acked(ack('../x', 7), s.source)
    await idle()
    expect(s.seqs('s1')).toEqual([1, 2, 3])
    s.uplink.acked(ack('s1', 3), s.source)
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]))
    await s.uplink.drop('s1')
    s.uplink.acked(ack('s1', 3), s.source)
    await idle()
    expect(s.seqs('s1')).toEqual([])
    expect(s.lines).toEqual([])
  })

  it('that cannot be written down must be retried before a later one', async () => {
    let broken = true
    const s = await start({
      spool: (real) => ({
        applyAck: (...args) =>
          broken ? Promise.reject(new EdgeError('storage_error', CONTENT)) : real.applyAck(...args),
      }),
    })
    s.uplink.online(s.source)
    await s.add('s1', 2)
    s.uplink.acked(ack('s1', 1), s.source)
    await vi.waitFor(() => expect(s.lines).toHaveLength(1))
    expect(s.lines).toEqual([
      {
        level: 'warn',
        message: 'confirmed records not cleared',
        fields: { sessionId: 's1', code: 'storage_error' },
      },
    ])
    broken = false
    s.uplink.acked(ack('s1', 2), s.source)
    await idle()
    expect(s.seqs('s1')).toEqual([1, 2])
    s.clock.advance(5000)
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]))
  })
})

describe('confirmations that come faster than they can be written down', () => {
  /** 每次清完了都要等 `go` 才返回，记下清到了几号 */
  async function slowly() {
    const calls: number[] = []
    const steps: ReturnType<typeof gate>[] = []
    const s = await start({
      spool: (real) => ({
        async applyAck(m, batch, reject) {
          const seq = m.ackedSeq
          calls.push(seq)
          const step = gate()
          steps.push(step)
          await real.applyAck(m, batch, reject)
          await step.opened
        },
      }),
    })
    s.uplink.online(s.source)
    await s.add('s1', 6)
    return { ...s, calls, go: () => steps.shift()!.open() }
  }

  it('are written down one at a time, without merging pending rejections', async () => {
    const s = await slowly()
    for (const seq of [1, 2, 3, 5, 4, 5, 6]) s.uplink.acked(ack('s1', seq), s.source)
    for (let i = 1; i <= 6; i++) {
      await vi.waitFor(() => expect(s.seqs('s1')).toEqual([1, 2, 3, 4, 5, 6].slice(i)), soon)
      expect(s.calls).toEqual([1, 2, 3, 4, 5, 6].slice(0, i))
      s.go()
    }
  })

  it('do not wait for those of another session', async () => {
    const s = await slowly()
    await s.add('s2', 2)
    s.uplink.acked(ack('s1', 1), s.source)
    s.uplink.acked(ack('s2', 1), s.source)
    expect(s.calls).toEqual([1, 1])
    await vi.waitFor(() => expect(s.seqs('s2')).toEqual([2]), soon)
    s.go()
    s.go()
  })

  it('are forgotten when the session is deleted, as its numbers start again', async () => {
    const s = await slowly()
    s.uplink.acked(ack('s1', 1), s.source)
    s.uplink.acked(ack('s1', 2), s.source)
    s.uplink.gone('s1')
    s.uplink.acked(ack('s1', 3), s.source)
    const dropped = s.uplink.drop('s1')
    s.uplink.acked(ack('s1', 4), s.source)
    await dropped
    await s.add('s1', 2)
    s.go()
    await idle()
    expect(s.calls).toEqual([1])
    expect(s.seqs('s1')).toEqual([1, 2])
  })
})

describe('other messages', () => {
  it('go out at once while nothing waits, and are dropped while offline', async () => {
    const s = await start()
    s.uplink.send(result('c1'))
    s.uplink.online(s.source)
    s.uplink.send(state)
    s.uplink.send(result('c2'))
    s.uplink.send(status)
    expect(s.line.news()).toEqual(['commands_state', 'result c2', 'machine_status'])
  })

  it('come after all records that wait, of every session, and in their own order', async () => {
    const s = await start()
    await s.add('s1', 7, long)
    await s.add('s2')
    s.line.block()
    s.uplink.online(s.source)
    s.uplink.send(state)
    s.uplink.info.emit('s3', { title: 'three' })
    await s.line.says('s1: 1 2 3')
    s.uplink.send(result('c1'))
    s.line.flush(true)
    await s.line.says(
      ...['s2: 1', 's1: 4 5 6', 's1: 7'],
      ...['commands_state', 'info s3 three -', 'result c1'],
    )
  })

  it('come after a record that waits because of the slow line', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = 4 * MiB + 1
    await s.add('s1')
    s.uplink.send(result('c1'))
    expect(s.line.news()).toEqual([])
    s.line.flush(true)
    await s.line.says('s1: 1', 'result c1')
  })

  it('wait for a slow line even when no record does', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = 4 * MiB + 1
    s.uplink.send(result('c1'))
    await s.add('s1')
    await idle()
    expect(s.line.news()).toEqual([])
    s.line.flush(true)
    await s.line.says('s1: 1', 'result c1')
  })

  it('that still wait when the connection is lost do not go out on the next one', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = 4 * MiB + 1
    s.uplink.send(result('c1'))
    s.again()
    s.line.flush(true)
    await idle()
    expect(s.line.news()).toEqual([])
  })
})

describe('live content', () => {
  it('goes out at once, and nowhere while offline', async () => {
    const s = await start()
    s.live('s1')
    s.uplink.online(s.source)
    s.live('s1', 5)
    expect(s.line.news()).toEqual(['live s1 5'])
    await idle()
    expect(s.rewatched).toEqual([])
  })

  it('is dropped while more than 1 MiB waits, and repeated once after that', async () => {
    const s = await start({ rewatch: (sessionId) => s.live(sessionId, 0) })
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = MiB
    s.live('s1', 1)
    expect(s.line.news()).toEqual(['live s1 1'])
    for (const offset of [2, 3, 4]) s.live('s1', offset)
    s.live('s2', 2)
    s.line.buffered = 1000
    // 中间缺了一段，接着发也没有用
    s.live('s1', 5)
    await idle()
    expect(s.line.news()).toEqual([])
    expect(s.rewatched).toEqual([])
    s.line.flush(true)
    await s.line.says('live s1 0', 'live s2 0')
    s.live('s1', 6)
    await idle()
    expect(s.line.news()).toEqual(['live s1 6'])
    expect(s.rewatched).toEqual(['s1', 's2'])
  })

  it('that is repeated is not dropped again because of its own length', async () => {
    const s = await start({
      rewatch(sessionId) {
        s.live(sessionId, 0, 'x'.repeat(MiB))
        s.uplink.live.emit(sessionId, 't1', { kind: 'usage', used: 1, size: 2 })
      },
    })
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = MiB + 1
    s.live('s1', 1)
    for (let i = 0; i < 5; i++) {
      s.line.flush()
      await idle()
    }
    expect(s.line.news()).toEqual(['live s1 0', 'live s1 usage'])
    expect(s.rewatched).toEqual(['s1'])
  })

  it('does not overtake a record of its session that waits', async () => {
    const s = await start({ rewatch: (sessionId) => s.live(sessionId, 0) })
    await s.add('s1', 4, long)
    s.line.block()
    s.uplink.online(s.source)
    await s.line.says('s1: 1 2 3')
    s.line.buffered = 1000
    s.live('s1', 1)
    s.live('s2', 1)
    expect(s.line.news()).toEqual(['live s2 1'])
    s.uplink.send(state)
    s.line.flush(true)
    await s.line.says('s1: 4', 'commands_state', 'live s1 0')
    expect(s.rewatched).toEqual(['s1'])
  })

  it('is held up by the title of its session too', async () => {
    const s = await start()
    await s.add('s2', 4, long)
    s.line.block()
    s.uplink.online(s.source)
    s.uplink.info.emit('s1', { title: 'one' })
    await s.line.says('s2: 1 2 3')
    s.line.buffered = 1000
    s.live('s1', 1)
    s.line.flush(true)
    await s.line.says('s2: 4', 'info s1 one -')
    await vi.waitFor(() => expect(s.rewatched).toEqual(['s1']))
  })

  it.each([
    ['is stored', undefined],
    ['cannot be stored', new EdgeError('storage_error', 'full')],
  ])('waits until an earlier record of its session %s, and is not lost', async (_, error) => {
    const steps = [gate(), gate()]
    let calls = 0
    const s = await start({
      spool: storingAfter(async () => {
        await steps[calls++]!.opened
        if (error) throw error
      }),
    })
    s.uplink.online(s.source)
    const appended = [s.uplink.append('s1', say()), s.uplink.append('s1', say())]
    const done = Promise.allSettled(appended)
    s.live('s1', 1)
    s.live('s2', 1)
    s.live('s1', 2)
    expect(s.line.news()).toEqual(['live s2 1'])
    steps[0]!.open()
    await Promise.allSettled([appended[0]])
    s.live('s1', 3)
    const records = error ? [] : ['s1: 1', 's1: 2']
    expect(s.line.news()).toEqual(records.slice(0, 1))
    steps[1]!.open()
    await done
    expect(s.line.news()).toEqual([...records.slice(1), ...['live s1 1', 'live s1 2', 'live s1 3']])
    s.live('s1', 4)
    expect(s.line.news()).toEqual(['live s1 4'])
    expect(s.rewatched).toEqual([])
  })

  it('from before the connection was lost does not go out on the next one', async () => {
    const stored = gate()
    const s = await start({ spool: storingAfter(() => stored.opened) })
    s.uplink.online(s.source)
    const appended = s.uplink.append('s1', say())
    s.live('s1', 1)
    s.again()
    stored.open()
    await appended
    await s.line.says('s1: 1')
  })

  it('is not repeated after the connection was lost', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = MiB + 1
    s.live('s1')
    s.uplink.offline()
    s.line.flush(true)
    await idle()
    s.again()
    await idle()
    expect(s.rewatched).toEqual([])
    expect(s.line.news()).toEqual([])
  })

  it('goes on for the others when one session cannot repeat it', async () => {
    const s = await start({
      rewatch(sessionId) {
        if (sessionId === 's1') throw new Error(CONTENT)
        s.live(sessionId, 0)
      },
    })
    s.uplink.online(s.source)
    s.line.buffered = MiB + 1
    s.live('s1')
    s.live('s2')
    s.line.flush(true)
    await s.line.says('live s2 0')
    s.uplink.send(state)
    expect(s.line.news()).toEqual(['commands_state'])
    expect(s.lines).toEqual([
      {
        level: 'error',
        message: 'live content not repeated',
        fields: { sessionId: 's1', code: 'internal' },
      },
    ])
  })
})

describe('titles and options', () => {
  it('go out at once, and the latest again after the reconciliation', async () => {
    const s = await start()
    s.open.add('s1')
    s.uplink.online(s.source)
    s.uplink.info.emit('s1', { title: 'one', options: options('a') })
    s.uplink.info.emit('s1', { options: options('b') })
    expect(s.line.news()).toEqual(['info s1 one a', 'info s1 - b'])
    s.uplink.offline()
    s.uplink.info.emit('s1', { title: 'two' })
    s.uplink.reportInfo()
    await s.add('s1')
    s.uplink.online(s.source)
    s.uplink.send(state)
    s.uplink.reportInfo()
    await s.line.says('s1: 1', 'commands_state', 'info s1 two b')
  })

  it('of closed sessions go out only once more', async () => {
    const s = await start()
    s.open.add('s2')
    s.uplink.info.emit('s1', { title: 'one' })
    s.uplink.info.emit('s2', { title: 'two' })
    s.uplink.online(s.source)
    s.uplink.reportInfo()
    expect(s.line.news()).toEqual(['info s1 one -', 'info s2 two -'])
    s.again()
    s.uplink.reportInfo()
    expect(s.line.news()).toEqual(['info s2 two -'])
  })

  it('of closed sessions are kept until they are really out', async () => {
    const s = await start()
    s.uplink.info.emit('s1', { title: 'one' })
    s.uplink.online(s.source)
    s.line.buffered = 4 * MiB + 1
    s.uplink.reportInfo()
    s.uplink.offline()
    s.line.buffered = 0
    s.uplink.online(s.source)
    s.line.open = false
    s.uplink.reportInfo()
    s.line.open = true
    s.again()
    s.uplink.reportInfo()
    expect(s.line.news()).toEqual(['info s1 one -'])
  })

  it('that are newer than the report are not forgotten with it', async () => {
    const s = await start()
    s.uplink.info.emit('s1', { title: 'one' })
    s.uplink.online(s.source)
    s.line.block()
    s.line.buffered = 4 * MiB + 1
    s.uplink.reportInfo()
    s.uplink.info.emit('s1', { title: 'two' })
    s.line.flush()
    await s.line.says('info s1 one -')
    s.again()
    s.uplink.reportInfo()
    s.line.flush(true)
    await s.line.says('info s1 two -')
  })
})

describe('a deleted session', () => {
  it('sends nothing any more, whatever waits or comes', async () => {
    const stored = gate()
    let slow = false
    const s = await start({
      spool: storingAfter(() => (slow ? stored.opened : Promise.resolve())),
      rewatch: (sessionId) => s.live(sessionId),
    })
    await s.add('s1', 4, long)
    await s.add('s2')
    s.line.block()
    s.uplink.online(s.source)
    await s.line.says('s1: 1 2 3')
    s.uplink.info.emit('s1', { title: 'one' })
    s.uplink.info.emit('s2', { title: 'two' })
    s.live('s1')
    slow = true
    const appended = s.uplink.append('s1', say())
    s.live('s1')
    s.uplink.gone('s1')

    s.live('s1')
    s.uplink.info.emit('s1', { title: 'one' })
    stored.open()
    expect(await appended).toBe(5)
    s.line.flush(true)
    await s.line.says('s2: 1', 'info s2 two -')
    s.live('s1')
    s.uplink.reportInfo()
    expect(s.line.news()).toEqual(['info s2 two -'])
    s.again()
    await s.line.says('s2: 1')
    expect(s.rewatched).toEqual([])
    expect(s.seqs('s1')).toEqual([1, 2, 3, 4, 5])
  })

  it('is gone from the spool after `drop`', async () => {
    const s = await start()
    s.uplink.online(s.source)
    await s.add('s1', 2)
    s.uplink.gone('s1')
    await s.uplink.drop('s1')
    expect(s.spool.sessions()).toEqual([])
    // 编号从头来，也照样发
    s.line.news()
    await s.add('s1')
    expect(s.line.news()).toEqual(['s1: 1'])
  })

  it('stays silent when it cannot be dropped, until that works', async () => {
    const error = new EdgeError('storage_error', 'broken')
    let broken = true
    const s = await start({
      spool: (real) => ({
        drop: (sessionId) => (broken ? Promise.reject(error) : real.drop(sessionId)),
      }),
    })
    await s.add('s1')
    s.uplink.gone('s1')
    await expect(s.uplink.drop('s1')).rejects.toBe(error)
    s.uplink.online(s.source)
    await idle()
    expect(s.line.news()).toEqual([])
    broken = false
    await s.uplink.drop('s1')
    expect(s.spool.sessions()).toEqual([])
  })
})

describe('settling', () => {
  /** 等着的，完了会变 */
  function settling(s: Awaited<ReturnType<typeof start>>) {
    const waiting = { over: false }
    void s.uplink.settled(5000).then(() => (waiting.over = true))
    return waiting
  }

  it('is over when all records are confirmed and the rest is written', async () => {
    const s = await start()
    await s.add('s1', 2)
    s.line.block()
    s.uplink.online(s.source)
    s.uplink.send(result('c1'))
    const waiting = settling(s)
    await s.line.says('s1: 1 2')
    s.line.flush()
    await s.line.says('result c1')
    s.uplink.acked(ack('s1', 1), s.source)
    await idle()
    expect(s.seqs('s1')).toEqual([1, 2])
    expect(waiting.over).toBe(false)
    s.uplink.acked(ack('s1', 2), s.source)
    await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]))
    await idle()
    // 结果还没写出去
    expect(waiting.over).toBe(false)
    s.line.flush()
    await vi.waitFor(() => expect(waiting.over).toBe(true))
    expect(s.clock.pending()).toBe(0)
  })

  it('waits for a record that is being stored, and for its confirmation', async () => {
    const stored = gate()
    const s = await start({ spool: storingAfter(() => stored.opened) })
    s.uplink.online(s.source)
    const appended = s.uplink.append('s1', say())
    const waiting = settling(s)
    await idle()
    expect(waiting.over).toBe(false)
    stored.open()
    await appended
    await idle()
    expect(s.line.news()).toEqual(['s1: 1'])
    expect(waiting.over).toBe(false)
    s.uplink.acked(ack('s1', 1), s.source)
    await vi.waitFor(() => expect(waiting.over).toBe(true))
  })

  it('does not wait for a record any more that could not be stored', async () => {
    const stored = gate()
    const error = new EdgeError('storage_error', 'full')
    const s = await start({
      spool: storingAfter(() => stored.opened.then(() => Promise.reject(error))),
    })
    s.uplink.online(s.source)
    const appended = s.uplink.append('s1', say())
    const waiting = settling(s)
    await idle()
    expect(waiting.over).toBe(false)
    stored.open()
    await expect(appended).rejects.toBe(error)
    await vi.waitFor(() => expect(waiting.over).toBe(true))
  })

  it('looks again when the last message is written, a record may have been sent', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.uplink.send(result('c1'))
    const waiting = settling(s)
    await s.add('s1')
    expect(s.line.news()).toEqual(['result c1', 's1: 1'])
    s.line.flush()
    await idle()
    expect(waiting.over).toBe(false)
    s.uplink.acked(ack('s1', 1), s.source)
    await vi.waitFor(() => expect(waiting.over).toBe(true))
  })

  it('looks again when the last message is written, a record may still be on its way', async () => {
    const stored = gate()
    const s = await start({ spool: storingAfter(() => stored.opened) })
    s.uplink.online(s.source)
    s.line.block()
    s.uplink.send(result('c1'))
    const waiting = settling(s)
    const appended = s.uplink.append('s1', say())
    s.line.flush(true)
    await idle()
    expect(waiting.over).toBe(false)
    stored.open()
    await appended
    s.uplink.acked(ack('s1', 1), s.source)
    await vi.waitFor(() => expect(waiting.over).toBe(true))
  })

  it('waits for a message too that came while the last one was being written', async () => {
    const s = await start()
    s.uplink.online(s.source)
    s.line.block()
    s.uplink.send(result('c1'))
    const waiting = settling(s)
    // 第一条写出去了，第二条还没有
    s.line.flush()
    s.uplink.send(result('c2'))
    await idle()
    expect(waiting.over).toBe(false)
    s.line.flush()
    await vi.waitFor(() => expect(waiting.over).toBe(true))
  })

  it('is over when the time is up', async () => {
    const s = await start()
    s.uplink.online(s.source)
    await s.add('s1')
    const waiting = settling(s)
    s.clock.advance(4999)
    await idle()
    expect(waiting.over).toBe(false)
    s.clock.advance(1)
    await vi.waitFor(() => expect(waiting.over).toBe(true))
  })

  it('is over when the connection is lost', async () => {
    const s = await start()
    s.uplink.online(s.source)
    await s.add('s1')
    const waiting = settling(s)
    await idle()
    expect(waiting.over).toBe(false)
    s.uplink.offline()
    await vi.waitFor(() => expect(waiting.over).toBe(true))
    expect(s.clock.pending()).toBe(0)
  })

  it('has nothing to wait for while offline, or for a deleted session', async () => {
    const s = await start()
    await s.add('s1')
    await s.uplink.settled(5000)
    s.uplink.online(s.source)
    await s.line.says('s1: 1')
    const waiting = settling(s)
    await idle()
    expect(waiting.over).toBe(false)
    s.uplink.gone('s1')
    await vi.waitFor(() => expect(waiting.over).toBe(true))
    await s.uplink.settled(5000)
    expect(s.clock.pending()).toBe(0)
  })
})

describe('with a real connection', () => {
  it('keeps the order and the limits when the center does not read, and when the line is cut', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const center = await startCenter()
    const clock = manualClock()
    const { log, lines } = memoryLog()
    logs.push(lines)
    const spool = await openSpool(await tempDir())
    const real = createConnection({
      config: {
        ...{ home: '/nowhere', serverUrl: center.url, machineId: 'm1', credential: 'c' },
        ...{ allowedRoots: ['~'], insecure: true, idleMinutes: 10, codex: {} },
      },
      ...{ edgeVersion: '0.1.0', clock, log },
    })
    /** 交给连接、还没写出去的最多有过多少 */
    let most = 0
    const connection: Pick<Connection, 'send' | 'buffered' | 'drained'> = {
      send(m) {
        const taken = real.send(m)
        most = Math.max(most, real.buffered)
        return taken
      },
      get buffered() {
        return real.buffered
      },
      drained: () => real.drained(),
    }
    const rewatched: string[] = []
    const uplink = createUplink({
      ...{ connection, spool, clock, log, isOpen: () => true },
      rewatch: (sessionId) => void rewatched.push(sessionId),
    })
    for (let i = 0; i < 15; i++) await uplink.append('s1', long)
    await uplink.append('s2', say())
    real.start({
      online: (source) => uplink.online(source),
      offline: () => uplink.offline(),
      message: (m, source) => m.type === 'records_ack' && uplink.acked(m, source),
      state: () => {},
    })
    try {
      const first = await center.online()
      first.socket.pause()
      await vi.waitFor(() => expect(real.buffered).toBeGreaterThan(0), soon)
      uplink.send(result('c1'))
      uplink.live.emit('s1', 't1', { kind: 'usage', used: 1, size: 2 })
      first.socket.resume()
      await first.heard('command_result')
      const all = '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15'
      const heard = first.received.slice(1).map(brief)
      expect(heard.at(-1)).toBe('result c1')
      expect(heard[1]).toBe('s2: 1')
      const seqs = (texts: string[]) =>
        texts.flatMap((text) => (text.startsWith('s1: ') ? [text.slice(4)] : [])).join(' ')
      expect(seqs(heard)).toBe(all)
      expect(most).toBeLessThan(4 * MiB + 100)
      await vi.waitFor(() => expect(rewatched).toEqual(['s1']), soon)

      first.send(ack('s1', 3))
      first.send(ack('s1', 6))
      first.send(ack('s2', 1))
      await vi.waitFor(() => expect(spool.pending('s1')).toHaveLength(9), soon)
      await vi.waitFor(() => expect(spool.sessions()).toEqual(['s1']), soon)
      first.cut()
      await vi.waitFor(() => expect(clock.armed(500)).toBe(1), soon)
      await uplink.append('s1', say())
      clock.advance(500)
      const second = await center.online()
      await vi.waitFor(() => {
        const again = second.received.slice(1).map(brief)
        expect(seqs(again)).toBe('7 8 9 10 11 12 13 14 15 16')
      }, soon)
      const settled = uplink.settled(5000)
      for (const seq of [9, 12, 15, 16]) second.send(ack('s1', seq))
      await settled
      expect(spool.sessions()).toEqual([])
    } finally {
      const stopped = real.stop()
      clock.advance(2000)
      await stopped
    }
  })
})

it('两会话交错确认。重连补发批尾相同，拒绝无来源、另一会话、旧连接的确认', async () => {
  const s = await start()
  await s.add('s1', 3)
  await s.add('s2', 2)
  s.uplink.online(s.source)
  await s.line.says('s1: 1 2 3', 's2: 1 2')
  s.uplink.offline()
  const next = Symbol()
  s.uplink.online(next)
  await s.line.says('s1: 1 2 3', 's2: 1 2')
  s.uplink.acked(ack('s1', 3), s.source)
  s.uplink.acked(ack('s1', 3), undefined as unknown as symbol)
  s.uplink.acked(ack('s1', 2), next)
  s.uplink.acked(ack('s2', 2), next)
  await vi.waitFor(() => expect(s.seqs('s2')).toEqual([]), soon)
  expect(s.seqs('s1')).toEqual([1, 2, 3])
  s.uplink.acked({ ...ack('s1', 3), rejected: [{ seq: 2, reason: 'invalid_record' }] }, next)
  await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]), soon)
  expect(s.spool.rejections('s1')).toEqual([{ seq: 2, reason: 'invalid_record' }])
})

it('关键结尾不能按永久拒收处理，只暂停本会话，换线核实原批后恢复', async () => {
  const s = await start()
  const end = {
    turnId: 't1',
    kind: 'turn_end',
    eventId: 'e1',
    at: '2026-12-28T00:00:00.000Z',
    body: { reason: 'interrupted' },
  } as const
  s.uplink.online(s.source)
  await s.uplink.appendTracked('s1', end)
  await s.line.says('s1: 1')
  s.uplink.acked({ ...ack('s1', 1), rejected: [{ seq: 1, reason: 'invalid_record' }] }, s.source)
  await vi.waitFor(() => expect(s.lines.length).toBeGreaterThan(0), soon)
  expect(s.seqs('s1')).toEqual([1])
  expect(() => s.uplink.assertReady('s2')).not.toThrow()
  expect(() => s.uplink.assertReady('s1')).toThrow()
  s.clock.advance(5000)
  await idle()
  expect(s.lines).toHaveLength(1)
  s.uplink.offline()
  const next = Symbol()
  s.uplink.online(next)
  await s.line.says('s1: 1')
  expect(() => s.uplink.assertReady('s1')).toThrow()
  s.uplink.acked(ack('s1', 1), next)
  await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]), soon)
  expect(() => s.uplink.assertReady('s1')).not.toThrow()
})

it('keeps a conflicting session queued, isolated and blocked until a new line verifies it', async () => {
  const s = await start()
  s.uplink.online(s.source)
  await s.add('s1')
  s.uplink.pause('s1', Symbol())
  expect(() => s.uplink.assertReady('s1')).not.toThrow()
  s.uplink.pause('s1', s.source)
  s.uplink.pause('s1', s.source)
  s.uplink.acked(ack('s1', 1), s.source)
  await s.add('s1')
  await s.add('s2')
  expect(s.line.news()).toEqual(['s1: 1', 's2: 1'])
  expect(s.seqs('s1')).toEqual([1, 2])
  expect(s.lines).toMatchObject([
    { message: 'record conflict, session sync paused', fields: { sessionId: 's1' } },
  ])
  expect(() => s.uplink.assertReady('s1')).toThrow()
  expect(() => s.uplink.assertReady('s2')).not.toThrow()
  s.uplink.offline()
  const next = Symbol()
  s.uplink.online(next)
  await vi.waitFor(() => expect(s.line.sent.length).toBe(2))
  expect(() => s.uplink.assertReady('s1')).toThrow()
  s.uplink.acked(ack('s1', 2), next)
  await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]))
  expect(() => s.uplink.assertReady('s1')).not.toThrow()
})
it('有效确认落盘期间再换线也能解除暂停', async () => {
  const release = gate(),
    started = gate()
  const s = await start({
    spool: (real) => ({
      async applyAck(...args) {
        started.open()
        await release.opened
        await real.applyAck(...args)
      },
    }),
  })
  s.uplink.online(s.source)
  await s.add('s1')
  s.uplink.pause('s1', s.source)
  expect(() => s.uplink.assertReady('s1')).toThrow()
  s.line.news()
  s.uplink.offline()
  const next = Symbol()
  s.uplink.online(next)
  await s.line.says('s1: 1')
  s.uplink.acked(ack('s1', 1), next)
  await started.opened
  s.again()
  release.open()
  await vi.waitFor(() => expect(s.seqs('s1')).toEqual([]))
  await idle()
  expect(() => s.uplink.assertReady('s1')).not.toThrow()
})

it('冲突暂停持久化到重新得到确认', async () => {
  const dir = await tempDir()
  const clock = manualClock(),
    { log } = memoryLog()
  const open = (spool: Spool) =>
    createUplink({
      connection: fakeLine(),
      spool,
      rewatch() {},
      isOpen() {
        return false
      },
      clock,
      log,
    })
  const before = await openSpool(dir)
  const uplink = open(before)
  const source = Symbol()
  uplink.online(source)
  await uplink.append('s1', say())
  uplink.pause('s1', source)
  expect(() => uplink.assertReady('s1')).toThrow()
  uplink.offline()
  await before.retry('s1')
  const reopened = open(await openSpool(dir))
  expect(() => reopened.assertReady('s1')).toThrow()
})

it('拒收落盘与重试接连中止，另一会话照常确认，旧连接同尾号不能清队', async () => {
  const dir = await tempDir()
  const clock = manualClock()
  const line = fakeLine()
  const spool = await openSpool(dir)
  const { log, lines } = memoryLog()
  const cancel = vi.fn()
  const uplink = createUplink({
    connection: line,
    spool,
    clock,
    log,
    rejectApproval: cancel,
    rewatch: () => {},
    isOpen: () => true,
  })
  const old = Symbol()
  uplink.online(old)
  for (const row of rejectedApproval.slice(0, 3)) {
    const { sessionId, seq, ...fields } = row
    await uplink.appendTracked(sessionId, {
      ...fields,
      at: '2026-12-30T00:00:00.000Z',
    } as NewRecord)
    await line.says('s1: ' + seq)
    if (seq === 1) {
      uplink.acked(ack('s1', 1), old)
      await vi.waitFor(() => expect(spool.pending('s1')).toHaveLength(0), soon)
    }
  }
  await uplink.append('s2', say())
  await line.says('s2: 1')
  const write = files.writeWhole
  let stops = 0
  const fail = vi.spyOn(files, 'writeWhole').mockImplementation(async (path, ...rest) => {
    if (path.endsWith('s1.txn') && stops < 2) {
      stops++
      throw store.ioError('ENOSPC')
    }
    await write(path, ...rest)
  })
  uplink.acked({ ...ack('s1', 2), rejected: [{ seq: 2, reason: 'approval_unavailable' }] }, old)
  uplink.acked(ack('s1', 3), old)
  uplink.acked(ack('s2', 1), old)
  await vi.waitFor(() => {
    expect(spool.pending('s2')).toHaveLength(0)
    expect(lines).toHaveLength(1)
  }, soon)
  clock.advance(5000)
  await vi.waitFor(() => expect(lines).toHaveLength(2), soon)
  expect(stops).toBe(2)
  expect(spool.confirmed('s1')).toBe(1)
  expect(cancel).not.toHaveBeenCalled()
  expect(spool.pending('s1').map((r) => r.seq)).toEqual([2, 3])
  fail.mockRestore()
  uplink.offline()
  const next = Symbol()
  uplink.online(next)
  clock.advance(5000)
  await line.says('s1: 3')
  expect(cancel.mock.calls).toEqual([['s1', 't1', 'a1']])
  expect(spool.confirmed('s1')).toBe(2)
  expect(spool.rejections('s1')).toEqual([{ seq: 2, reason: 'approval_unavailable' }])
  uplink.acked(ack('s1', 3), old)
  await idle()
  expect(spool.pending('s1').map((r) => r.seq)).toEqual([3])
  uplink.acked(ack('s1', 3), next)
  await vi.waitFor(() => expect(spool.pending('s1')).toHaveLength(0), soon)
  uplink.offline()
  const reopened = await openSpool(dir)
  expect(reopened.confirmed('s1')).toBe(3)
  expect(reopened.rejections('s1')).toEqual([{ seq: 2, reason: 'approval_unavailable' }])
  expect(cancel).toHaveBeenCalledTimes(1)
})

describe('single-use detail replies', () => {
  it('yields to control traffic, rechecks when drained, and keeps a bounded queue', async () => {
    const { uplink, source, line, add, spool } = await start()
    uplink.online(source)
    line.block()
    uplink.send(status)
    const stop = new AbortController()
    const build = vi.fn(
      () =>
        ({
          type: 'tool_detail_result',
          requestId: 'req',
          sessionId: 's',
          turnId: 't',
          callKey: 'key',
          bindingVersion: 1,
          ok: false,
          reason: 'busy',
        }) as const,
    )
    const addDetail = () => uplink.detail(source, 's', stop.signal, build)
    expect(addDetail()).toBe(true)
    await add('s')
    uplink.send(result('approval'))
    await line.says('machine_status', 's: 1', 'result approval')
    expect(build).not.toHaveBeenCalled()
    expect(Array.from({ length: 10 }, addDetail).filter(Boolean).length).toBeLessThan(10)
    stop.abort()
    const fresh = new AbortController()
    expect(uplink.detail(source, 's', fresh.signal, build)).toBe(true)
    line.flush(true)
    await line.says('tool_detail_result')
    expect(build).toHaveBeenCalledOnce()
    expect(spool.pendingCount()).toBe(1)
    expect(uplink.detail(Symbol(), 's', fresh.signal, build)).toBe(false)
  })

  it('drops queued details on session deletion and replacement', async () => {
    const { uplink, source, line, again } = await start()
    uplink.online(source)
    line.block()
    uplink.send(status)
    const build = vi.fn(() => undefined)
    const signal = new AbortController().signal
    expect(uplink.detail(source, 's', signal, build)).toBe(true)
    expect(uplink.detail(source, 'other', signal, build)).toBe(true)
    uplink.gone('s')
    expect(uplink.canRead(source, 's')).toBe(false)
    again()
    line.flush(true)
    await line.says('machine_status')
    expect(build).not.toHaveBeenCalled()
  })
})
