// 找出适配器留下的命令并结束。这里的命令都是真的 shell，由测试自己起
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ADAPTER_ENV, endLeftovers } from '../../src/driver/acp/leftovers.js'
import { alive, groupMembers, slow } from './helpers.js'

const NAME = 'TEST_CALL_ID'
const started: ChildProcess[] = []
/** 换到别的组里去的那个 */
let detached: number | undefined
let dir = ''
/** 每个测试一个：找的时候看的是整台机器，别的测试也在跑 */
let marker = ''

beforeEach(async () => {
  marker = randomUUID()
  dir = await mkdtemp(join(tmpdir(), 'leftovers-'))
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const { pid } of started.splice(0)) {
    if (groupMembers(pid!).length > 0) process.kill(-pid!, 'SIGKILL')
    await vi.waitFor(() => expect(groupMembers(pid!)).toEqual([]), slow)
  }
  if (detached !== undefined && commandLine(detached).startsWith('sleep 604')) {
    process.kill(detached, 'SIGKILL')
  }
  detached = undefined
  await rm(dir, { recursive: true, force: true })
})

const file = (name: string) => join(dir, name)
/** 我们的适配器起的命令，编号是 `id` */
const marked = (id: string) => ({ [ADAPTER_ENV]: marker, [NAME]: id })
const end = (...ids: string[]) => endLeftovers(marker, NAME, ids)

/** 起一条命令，在自己的进程组里，等到它里面的 `sleeps` 个 sleep 都在跑。返回组里的进程，最外面的在前 */
async function command(
  script: string,
  env: Record<string, string>,
  sleeps = 1,
): Promise<[number, ...number[]]> {
  const child = spawn('sh', ['-c', script], {
    ...{ cwd: dir, detached: true, stdio: 'ignore' as const },
    env: { PATH: process.env.PATH, ...env },
  })
  started.push(child)
  const pid = child.pid!
  await vi.waitFor(() => {
    const sleeping = groupMembers(pid).filter((one) => commandLine(one).startsWith('sleep '))
    expect(sleeping).toHaveLength(sleeps)
  }, slow)
  return [pid, ...groupMembers(pid).filter((one) => one !== pid)]
}

function commandLine(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ')
  } catch {
    return ''
  }
}

/** 发出去的信号，照样发。`before` 在每次发之前执行 */
function signals(before: (pid: number) => void = () => {}) {
  const sent: [number, string | number | undefined][] = []
  const kill = process.kill.bind(process)
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal !== 0) {
      sent.push([pid, signal])
      before(pid)
    }
    return kill(pid, signal)
  })
  return sent
}

const areAlive = (pids: number[]) => Promise.all(pids.map(alive))

describe('commands that were left behind', { timeout: 30_000 }, () => {
  it('are ended, the shell before its child, so that its next line never runs', async () => {
    const [shell, child] = await command('sleep 600; touch next', marked('c1'))
    const sent = signals()
    expect(await end('c1')).toBe(0)
    // 返回的这一刻就都没了
    expect(groupMembers(shell)).toEqual([])
    expect(sent).toEqual([
      [shell, 'SIGTERM'],
      [child, 'SIGTERM'],
    ])
    expect(existsSync(file('next'))).toBe(false)
  })

  it('get SIGTERM once, and SIGKILL after 3 seconds when they ignore it', async () => {
    const script = `trap '' TERM; sleep 600; touch next`
    const [shell, child] = await command(script, marked('c1'))
    const sent = signals()
    const startedAt = performance.now()
    expect(await end('c1')).toBe(0)
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(3000)
    expect(groupMembers(shell)).toEqual([])
    expect(sent).toEqual([
      [shell, 'SIGTERM'],
      [child, 'SIGTERM'],
      [shell, 'SIGKILL'],
      [child, 'SIGKILL'],
    ])
    expect(existsSync(file('next'))).toBe(false)
  })

  it('are searched for again, until nothing is found any more', async () => {
    // shell 要等子进程没了才处理信号，然后接着跑下一条
    const script = 'trap : TERM; sleep 601; sleep 602; sleep 603; touch end'
    const [shell] = await command(script, marked('c1'))
    const sent = signals()
    expect(await end('c1')).toBe(0)
    expect(groupMembers(shell)).toEqual([])
    expect(new Set(sent.map(([, signal]) => signal))).toEqual(new Set(['SIGTERM']))
    // 三条 sleep 各是一个新的进程
    expect(new Set(sent.map(([pid]) => pid)).size).toBeGreaterThanOrEqual(4)
  })

  it('are found in every group, also when their parent is gone', async () => {
    const [first] = await command('sleep 600', marked('c1'))
    const [second] = await command('sleep 600', marked('c.2|.*'))
    const script = 'setsid sleep 604 & echo $! > pid; exec sleep 600'
    const [third] = await command(script, marked('c3'))
    // 写完了才有换行
    await vi.waitFor(() => expect(readFileSync(file('pid'), 'utf8')).toMatch(/^\d+\n$/), slow)
    detached = Number(readFileSync(file('pid'), 'utf8'))
    expect(await end('c1', 'c.2|.*', 'c3')).toBe(0)
    expect(await areAlive([first, second, third, detached])).toEqual(Array(4).fill(false))
  })

  it('do not include anything without exactly this marker and one of these ids', async () => {
    const mine = { [ADAPTER_ENV]: marker }
    const c1 = { [NAME]: 'c1' }
    const others = [
      ...['c10', 'c', 'xc1', 'C1', 'cx2', ''].map(marked),
      { ...mine, [`X${NAME}`]: 'c1' },
      { ...mine, [NAME.toLowerCase()]: 'c1' },
      { ...mine, OTHER: `${NAME}=c1` },
      mine,
      // 编号对，是别的适配器起的，或者不知道是谁起的
      c1,
      ...[randomUUID(), '', `${marker}0`, marker.slice(1)].map((other) => {
        return { ...c1, [ADAPTER_ENV]: other }
      }),
      { ...c1, OTHER: `${ADAPTER_ENV}=${marker}` },
      {},
    ]
    const running = await Promise.all(others.map((env) => command('exec sleep 600', env)))
    const sent = signals()
    expect(await end('c1', 'c.2', '.*', `c1\0OTHER=x`)).toBe(0)
    expect(sent).toEqual([])
    expect(await areAlive(running.flat())).toEqual(others.map(() => true))
  })

  it('do not include processes of other users', async () => {
    const [pid] = await command('exec sleep 600', marked('c1'))
    const { geteuid } = process
    vi.spyOn(process, 'geteuid').mockImplementation(() => geteuid!() + 1)
    expect(await end('c1')).toBe(0)
    expect(await alive(pid)).toBe(true)
  })

  it('spares the new children of an earlier command even in a new group', async () => {
    const fifo = file('fifo')
    await promisify(execFile)('mkfifo', [fifo])
    const script =
      'sleep 600 & read line < fifo; setsid sleep 604 & echo $! > pid; sleep 601 & wait'
    const previous = await command(script, marked('c1'))
    writeFileSync(fifo, 'go\n')
    await vi.waitFor(() => expect(readFileSync(file('pid'), 'utf8')).toMatch(/^\d+\n$/), slow)
    detached = Number(readFileSync(file('pid'), 'utf8'))
    await vi.waitFor(() => {
      expect(commandLine(detached!)).toMatch(/^sleep 604/)
      expect(groupMembers(previous[0])).toHaveLength(3)
    }, slow)
    const old = [...groupMembers(previous[0]), detached]
    const current = await command('sleep 600', marked('c1'))
    const sent = signals()
    expect(await endLeftovers(marker, NAME, ['c1'], new Set(previous))).toBe(0)
    expect(sent.map(([pid]) => pid)).toEqual(current)
    expect(await areAlive(old)).toEqual(old.map(() => true))
  })

  it('do not include our own process', async () => {
    const [pid] = await command('exec sleep 600', marked('c1'))
    const { href } = new URL('../../src/driver/acp/leftovers.ts', import.meta.url)
    const code = `import { endLeftovers } from '${href}'
      console.log('left', await endLeftovers('${marker}', '${NAME}', ['c1']))`
    // 它自己的环境里也有这个编号
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', code],
      { env: { ...process.env, ...marked('c1') } },
    )
    expect(stdout).toBe('left 0\n')
    expect(await alive(pid)).toBe(false)
  })

  it('are looked at again right before each signal', async () => {
    // 子 shell 收到一行就换成别的程序，环境里不再有编号，和进程号被别人用了一样
    const fifo = file('fifo')
    await promisify(execFile)('mkfifo', [fifo])
    const script = `(read line < fifo; exec env -u ${NAME} sleep 605) & sleep 600; wait`
    const [shell, ...children] = await command(script, marked('c1'))
    const other = children.find((pid) => !commandLine(pid).startsWith('sleep'))!
    const sent = signals((pid) => {
      if (pid !== shell || sent.length > 1) return
      writeFileSync(fifo, 'go\n')
      const deadline = Date.now() + 10_000
      while (!commandLine(other).startsWith('sleep 605') && Date.now() < deadline);
    })
    expect(await end('c1')).toBe(0)
    expect(sent.map(([pid]) => pid)).not.toContain(other)
    expect(await alive(other)).toBe(true)
  })

  it('count as gone when only their parent has not noticed', async () => {
    // 换成 sleep 的父进程不会收掉它的子进程
    const [parent, child] = await command(`${NAME}=c1 sleep 606 & exec sleep 600`, marked(''), 2)
    const startedAt = performance.now()
    expect(await end('c1')).toBe(0)
    expect(performance.now() - startedAt).toBeLessThan(3000)
    expect(await areAlive([parent, child!])).toEqual([true, false])
    expect(existsSync(`/proc/${child}`)).toBe(true)
  })

  it('are given up after 8 seconds, and counted', async () => {
    const [pid] = await command('exec sleep 600', marked('c1'))
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    const startedAt = performance.now()
    expect(await end('c1')).toBe(1)
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(8000)
    expect(kill.mock.calls).toEqual([
      [pid, 'SIGTERM'],
      [pid, 'SIGKILL'],
    ])
  })
})
