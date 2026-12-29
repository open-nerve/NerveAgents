import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentDriver } from '../../src/driver/types.js'
import { EdgeError } from '../../src/errors.js'
import { gate } from '../store/helpers.js'
import { cleanup, IDLE_MS, slow, start, stubDriver } from './helpers.js'

afterEach(cleanup)

const TYPED = '~/typed-by-the-user'
const REAL = '/real/place'
const notAllowed = new EdgeError('dir_not_allowed', 'not allowed')

/** 记下打开会话时给的目录。每个回合马上做完 */
function driverFor(cwds: string[]): () => AgentDriver {
  const driver = stubDriver((session) => session.push({ type: 'turn_end', reason: 'completed' }))
  return () => ({
    ...driver,
    open(input) {
      cwds.push(input.cwd)
      return driver.open(input)
    },
  })
}

/** 目录检查由测试决定怎么答，默认答真实路径 */
async function begin(answer: (path: string) => Promise<unknown> = () => Promise.resolve()) {
  const cwds: string[] = []
  const asked: string[] = []
  const s = await start(
    {},
    {
      driver: driverFor(cwds),
      async checkDir(path) {
        asked.push(path)
        await answer(path)
        return { resolvedPath: REAL }
      },
    },
  )
  return { ...s, cwds, asked }
}

describe('the directory of a session', () => {
  it('is checked before the agent is started, which gets the real path', async () => {
    const marked: string[] = []
    const cwds: string[] = []
    const s = await start(
      {},
      {
        driver: driverFor(cwds),
        checkDir: () => Promise.resolve({ resolvedPath: REAL }),
        marks: (marks) => ({
          ...marks,
          mark(sessionId, turn) {
            marked.push(turn.cwd)
            return marks.mark(sessionId, turn)
          },
        }),
      },
    )
    await s.prompt({ cwd: TYPED })
    await s.ended()
    await s.manager.setOption({
      ...{ sessionId: 's2', agent: 'codex', cwd: TYPED, nativeSessionId: 'n2' },
      ...{ options: {}, option: 'model', value: 'x' },
    })
    expect(cwds).toEqual([REAL, REAL])
    expect(marked).toEqual([REAL])
    expect(JSON.stringify(s.logs)).not.toContain(TYPED)
  })

  it('is checked for each message and each change, also while the agent is open', async () => {
    let allowed = true
    const s = await begin(() => (allowed ? Promise.resolve() : Promise.reject(notAllowed)))
    await s.prompt({ cwd: TYPED })
    await s.ended('t1')
    allowed = false
    await expect(s.prompt({ cwd: TYPED })).rejects.toBe(notAllowed)
    await expect(s.setOption({ cwd: TYPED })).rejects.toBe(notAllowed)
    expect(s.asked).toEqual([TYPED, TYPED, TYPED])
    // 没有交给 agent，什么也没留下
    expect(s.records('t2')).toEqual([])
    expect(s.marks.all()).toEqual([])
    expect(s.manager.runningTurns()).toEqual([])
    allowed = true
    await s.prompt({ cwd: TYPED })
    await s.ended('t3')
    expect(s.cwds).toHaveLength(1)
  })

  it('is not used when the check says no, and the session is forgotten', async () => {
    const s = await begin(() => Promise.reject(notAllowed))
    await expect(s.prompt()).rejects.toBe(notAllowed)
    await expect(s.setOption({})).rejects.toBe(notAllowed)
    expect(s.cwds).toEqual([])
    await vi.waitFor(() => expect(s.clock.pending()).toBe(0))
  })

  it('is checked when it is the turn of the message, not when it arrives', async () => {
    const first = gate()
    const s = await begin(() => (s.asked.length === 1 ? first.opened : Promise.resolve()))
    const changed = s.setOption({})
    const prompted = s.prompt()
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's1', turnId: 't1' }])
    first.open()
    await changed
    await prompted
    expect(s.asked).toHaveLength(2)
  })
})

describe('a directory that is somewhere else by now', () => {
  /** 每次检查得到 `s.place`。`did` 是适配器的打开和关掉、收到消息，按先后 */
  async function moving(ends = true, closed?: Promise<void>) {
    const did: string[] = []
    const marked: string[] = []
    const place = { now: '/one' }
    const stub = stubDriver((session) => {
      did.push('prompt')
      if (ends) session.push({ type: 'turn_end', reason: 'completed' })
    })
    const s = await start(
      {},
      {
        driver: () => ({
          ...stub,
          async open(input) {
            did.push(`open ${input.cwd} ${input.nativeSessionId ?? 'new'}`)
            const session = await stub.open(input)
            const { close } = session
            return Object.assign(session, {
              async close() {
                did.push(`close ${input.cwd}`)
                if (closed) await closed
                await close()
                if (closed) did.push(`closed ${input.cwd}`)
              },
            })
          },
        }),
        checkDir: () => Promise.resolve({ resolvedPath: place.now }),
        marks: (marks) => ({
          ...marks,
          mark(sessionId, turn) {
            marked.push(turn.cwd)
            return marks.mark(sessionId, turn)
          },
        }),
      },
    )
    return { ...s, did, marked, place }
  }

  it('gets a new agent before the next message', async () => {
    const s = await moving()
    await s.prompt()
    await s.ended('t1')
    await s.prompt()
    await s.ended('t2')
    s.place.now = '/two'
    await s.prompt()
    await s.ended('t3')
    const first = ['open /one new', 'prompt', 'prompt', 'close /one']
    expect(s.did).toEqual([...first, 'open /two native-1', 'prompt'])
    expect(s.marked).toEqual(['/one', '/one', '/two'])
  })

  it('gets no new agent as long as the old one is there', async () => {
    const closed = gate()
    const s = await moving(true, closed.opened)
    await s.prompt()
    await s.ended()
    s.place.now = '/two'
    const prompted = s.prompt()
    await vi.waitFor(() => expect(s.did).toContain('close /one'))
    closed.open()
    await prompted
    expect(s.did.slice(2)).toEqual(['close /one', 'closed /one', 'open /two native-1', 'prompt'])
  })

  it('gets a new agent before an option is changed', async () => {
    const s = await moving()
    await s.prompt()
    await s.ended()
    s.place.now = '/two'
    await s.setOption({})
    expect(s.did.slice(2)).toEqual(['close /one', 'open /two native-1'])
  })

  it('does not end a turn, an option is changed where the agent is', async () => {
    const s = await moving(false)
    await s.prompt()
    s.place.now = '/two'
    await s.setOption({})
    expect(s.did).toEqual(['open /one new', 'prompt'])
    expect(s.manager.runningTurns()).toHaveLength(1)
    await s.manager.cancel('s1', 't1')
    await s.ended('t1')
    await s.prompt()
    expect(s.did.slice(2)).toEqual(['close /one', 'open /two native-1', 'prompt'])
  })
})

describe('a check that takes long', () => {
  const never = () => new Promise<never>(() => {})

  it('ends when the message is cancelled, and does not hold up the next one', async () => {
    const s = await begin(() => (s.asked.length === 1 ? never() : Promise.resolve()))
    const prompted = s.prompt()
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    await s.manager.cancel('s1', 't1')
    await expect(prompted).rejects.toMatchObject({ code: 'no_turn_in_progress' })
    expect(s.manager.runningTurns()).toEqual([])
    await s.prompt()
    await s.ended('t2')
    expect(s.records('t1')).toEqual([])
  })

  it('ends when the session is closed', async () => {
    const s = await begin(never)
    const prompted = s.prompt()
    const changed = s.setOption({})
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    const closed = s.manager.closeSession('s1')
    await expect(prompted).rejects.toMatchObject({ code: 'no_turn_in_progress' })
    await expect(changed).rejects.toMatchObject({ code: 'session_not_found' })
    await closed
    expect(s.cwds).toEqual([])
  })

  it('ends when the program stops', async () => {
    const s = await begin(never)
    const changed = s.setOption({})
    const refused = expect(changed).rejects.toMatchObject({ code: 'command_undelivered' })
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    await s.manager.stop()
    await refused
    expect(s.cwds).toEqual([])
  })
})

describe('a session', () => {
  it('is open for as long as its adapter is', async () => {
    const opened = gate()
    const s = await begin(() => opened.opened)
    expect(s.manager.isOpen('s1')).toBe(false)
    const prompted = s.prompt()
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    expect(s.manager.isOpen('s1')).toBe(false)
    opened.open()
    await prompted
    await s.ended()
    expect(s.manager.isOpen('s1')).toBe(true)
    expect(s.manager.isOpen('s2')).toBe(false)
    await s.clock.untilArmed(IDLE_MS)
    s.clock.advance(IDLE_MS)
    await vi.waitFor(() => expect(s.manager.isOpen('s1')).toBe(false), slow)
  })
})
