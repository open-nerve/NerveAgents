// 一套真实的程序：中心、边缘程序、中间的代理和登录好的浏览器，只有 agent 是假的
import { execFile, spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, inject, test, vi } from 'vitest'
import type {
  ChosenOptions,
  CommandState,
  Session,
  TimelineRecord,
  UserMessageTimelineRecord,
} from '@nerveagents/protocol'
import type { EdgeConfig } from '../../edge/src/config/config.js'
import type { Fields } from '../../edge/src/log.js'
import type { Fake } from '../../edge/test/driver/helpers.js'
import {
  configOf,
  doAll,
  endPrograms,
  follow,
  startProgram,
  writeHome,
  type Program,
  type Started,
} from '../../edge/test/edge-helpers.js'
import { fakeAgent, type Scenario, type Step } from '../../edge/test/fake-agent/scenario.js'
import { createApi, patient, type Api } from './api.js'
import { caughtUp, checkAll } from './check.js'
import { startProxy, type Proxy } from './flaky-proxy.js'
import { explain, keepScenario, redact } from './report.js'
import type { Run } from './run.js'

const SERVER = fileURLToPath(new URL('../dist/nerveagents-server', import.meta.url))
export const CLI = fileURLToPath(new URL('../../edge/dist/cli.js', import.meta.url))

/** 做完一个工具调用。前面那句话到这里才算说完，才有记录 */
export const work = (id: string): Step => ({
  ...{ do: 'tool', id, kind: 'execute', titles: ['查看文件'], status: 'completed' },
})

export interface Options {
  toolCut?: string
  nativeReader?: boolean
  scenario?: Scenario
  /** 边缘程序的配置里和平时不同的几项 */
  config?: Partial<EdgeConfig>
  /** 这个测试里两边本来就该有的警告，写成 `说明: 原因` */
  warnings?: string[]
  /** 这个测试里哪几条连接该自己断开，写法见 `Proxy.ends` */
  ends?: unknown[]
}

export interface Stack {
  api: Api
  password: string
  /** 又一个用这个密码登录的浏览器 */
  browser(password: string): Promise<Api>
  machineId: string
  /** 夹在边缘程序和中心之间 */
  link: Proxy
  agent: Fake
  config: EdgeConfig
  /** 最近一次启动的边缘程序 */
  readonly edge: Program
  /** 正常退出时返回。不写就是最近启动的那个 */
  stopEdge(edge?: Program): Promise<void>
  killEdge(): Promise<void>
  startEdge(home?: string, cut?: string): Promise<void>
  /** 启动过的边缘程序用过的目录 */
  homes: Set<string>
  /** 网页手里的都是最新的了，才停 */
  stopServer(): Promise<void>
  killServer(): Promise<void>
  /** 地址和原来的一样，浏览器也连上了 */
  startServer(): Promise<void>
  restartServer(): Promise<void>
  /** 在中心运行时做数据库快照。调用返回的函数会停中心、清空并恢复本场景的库，再启动中心。 */
  backup(): Promise<() => Promise<void>>
  /** 只有刻意重复同一句话的剧本才指定实际送达顺序和未送达的回合。 */
  sameText?: { delivered: string[]; unsent: string }
  /** 备份后才开始的回合，重启后只补到结尾，或只收到一条无法归位的迟到补正。 */
  afterBackup?: {
    sessionId: string
    prompt: UserMessageTimelineRecord
    correctionOnly?: { before: TimelineRecord[]; boundary: number }
  }
  /** 不再启动，程序和浏览器都正常结束 */
  end(): Promise<void>
  /** 在假 agent 的目录里新建一个会话，浏览器看着它 */
  newSession(options?: ChosenOptions): Promise<Session>
  /** 让剧本里的 `gate` 过去 */
  open(gate: string): Promise<void>
  /** 等到最近启动的这个边缘程序记了这样一行日志 */
  logged(message: string): Promise<Fields>
  /** 只为了读，和把一个时间改到过去 */
  sql<T>(query: string): Promise<T[]>
  /** 两边写到标准输出和标准错误的全部 */
  written(): string
  /** 不能出现在日志里的 */
  secrets: Set<string>
  warnings: string[]
  ends: unknown[]
  /** 线上经过的和两边的日志，没通过时看。和 written 不同，已经隐去了凭证 */
  report(): string
  /** 有一边自己退出，或者哪条消息不合定义，就在这里报错 */
  broken: Promise<never>
  /** 不管到了哪一步，都收拾干净 */
  stop(): Promise<void>
}

/** 占着一个端口，中心重启之后还是它。目录建得成就是没有别的测试在用 */
async function claimPort(run: Run): Promise<{ port: number; release(): Promise<void> }> {
  for (;;) {
    // 比系统自动分配的那一段小
    const port = randomInt(20_000, 32_000)
    const claim = join(run.dir, `port-${port}`)
    // 已经有了的话返回 undefined
    if (!(await mkdir(claim, { recursive: true }))) continue
    const probe = createServer()
    const free = await new Promise<boolean>((resolve) => {
      probe.on('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true))
    })
    if (free) {
      probe.close()
      await once(probe, 'close')
      return { port, release: () => rm(claim, { recursive: true }) }
    }
    await rm(claim, { recursive: true })
  }
}

/** 用容器里的 `psql`。每一行是一个 JSON */
async function psql(run: Run, database: string, query: string): Promise<unknown[]> {
  const psql = ['psql', '-U', 'postgres', '-d', database, '-XAtq', '-v', 'ON_ERROR_STOP=1']
  const args = ['exec', run.postgres.container, ...psql, '-c', query]
  const { stdout } = await promisify(execFile)('docker', args, { maxBuffer: 1 << 28 })
  const lines = stdout.split('\n').filter((line) => line !== '')
  return lines.map((line) => JSON.parse(line) as unknown)
}

/** `name` 是没起来的时候，写经过的文件的名字 */
export async function startStack(options: Options = {}, name = 'stack'): Promise<Stack> {
  const { scenario = {}, config: over, warnings = [], ends = [] } = options
  const run = inject('run')
  const { port, release } = await claimPort(run)
  const url = `http://127.0.0.1:${port}`
  const database = `test_${randomUUID().replaceAll('-', '')}`
  const password = randomUUID()
  const undo: (() => unknown)[] = [release]
  const centers: Started[] = []
  const edges: Program[] = []
  const secrets = new Set([password, run.postgres.password])
  keepScenario(secrets, scenario)

  let fault!: (error: Error) => void
  const broken = new Promise<never>((_, reject) => (fault = reject))
  broken.catch(() => {}) // 测试已经结束了的话，没有人在等
  /** 我们让它退出的，代号不是 0 也由我们来看 */
  const expected = new Set<Started>()
  function guard(name: string, program: Started): void {
    void program.exited.then(([code, signal]) => {
      if (!expected.has(program)) fault(new Error(`${name} has exited (${signal ?? code})`))
    })
  }
  async function terminate(name: string, program: Started | undefined): Promise<void> {
    if (!program || expected.has(program)) return
    expected.add(program)
    program.child.kill('SIGTERM')
    const late = sleep(patient.timeout, undefined, { ref: false }).then(() => {
      throw new Error(`${name} does not end`)
    })
    const [code, signal] = await Promise.race([program.exited, late])
    if (code !== 0) throw new Error(`${name} has ended with ${signal ?? code}`)
  }

  async function kill(program: Started): Promise<void> {
    expected.add(program)
    program.child.kill('SIGKILL')
    await program.exited
  }

  async function browser(withPassword: string): Promise<Api> {
    const one = createApi(url, fault, secrets)
    await one.signIn(withPassword)
    undo.push(() => one.close())
    await one.connect()
    return one
  }

  async function startServer(): Promise<void> {
    const { host, password: databasePassword } = run.postgres
    const env = {
      NA_PUBLIC_URL: url,
      NA_LISTEN_ADDR: `127.0.0.1:${port}`,
      NA_DATABASE_URL: `postgres://postgres:${databasePassword}@${host}/${database}?sslmode=disable`,
      NA_REDIS_URL: run.redis,
      NA_INITIAL_PASSWORD: password,
      ...run.mark,
    }
    const child = spawn(SERVER, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const center = follow(child)
    centers.push(center)
    guard('the center', center)
    const ready = vi.waitFor(async () => {
      if (!(await fetch(`${url}/healthz`)).ok) throw new Error('the center is not ready')
    }, patient)
    await Promise.race([ready, broken])
  }

  const report = () => {
    const text = [
      ...['==== between the edge and the center ====', link?.trace()],
      ...centers.flatMap((center) => ['==== the center ====', center.stderr()]),
      ...edges.flatMap((edge) => ['==== the edge program ====', edge.stderr()]),
    ].join('\n')
    return redact(text, secrets)
  }
  let link: Proxy | undefined

  const stop = () => doAll(...undo.splice(0).reverse())

  try {
    await psql(run, 'postgres', `CREATE DATABASE ${database}`)
    undo.push(() => psql(run, 'postgres', `DROP DATABASE ${database} WITH (FORCE)`))
    undo.push(async () => {
      for (const center of centers) await kill(center)
    })
    await startServer()
    const api = await browser(password)
    const finished = () =>
      stack.sql<CommandState>(`
        SELECT jsonb_build_object('id', id, 'kind', kind, 'sessionId', session_id, 'status', status)
               || CASE WHEN error IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('error', error) END
        FROM command WHERE finished_at IS NOT NULL`)
    const { machineId, credential } = await api.enroll((await api.createCode()).code)

    const proxy = (link = await startProxy(url, fault))
    undo.push(() => proxy.close())
    // 真实的适配器也不会马上退出：边缘程序不等它的话，最后就看得到
    const agent = await fakeAgent({ linger: 300, ...scenario })
    undo.push(() => agent.cleanup())
    if (options.nativeReader)
      await writeFile(
        agent.cliPath,
        await readFile(new URL('./native-reader.mjs', import.meta.url)),
      )
    const config = { ...configOf(agent, proxy.url), machineId, credential, ...over }
    secrets.add(agent.dir)
    secrets.add(config.home)
    secrets.add(config.credential)
    await writeHome(config)
    undo.push(() => {
      edges.forEach((edge) => expected.add(edge))
      return endPrograms(edges)
    })

    let projectId: string | undefined
    const stack: Stack = {
      ...{ api, password, browser, machineId, agent, config, secrets, warnings, ends },
      ...{ broken, report, stop, link: proxy, homes: new Set() },
      get edge() {
        return edges.at(-1)!
      },
      async startEdge(home = config.home, cut?: string) {
        secrets.add(home)
        proxy.back('edge')
        const probe = new URL('./tool-stops.mjs', import.meta.url)
        if (cut) probe.searchParams.set('cut', cut)
        const edge = startProgram(CLI, home, cut ? ['--import', probe.href] : [])
        stack.homes.add(home)
        edges.push(edge)
        guard('the edge program', edge)
      },
      async stopEdge(edge = stack.edge) {
        if (edge === stack.edge) proxy.leaving('edge')
        await terminate('the edge program', edge)
      },
      async killEdge() {
        proxy.leaving('edge')
        await kill(stack.edge)
      },
      async stopServer() {
        await caughtUp(stack)
        // 正常停止之前已经写入的结果，网页也应当收到了。不能留到重连时靠快照补齐。
        const stored = await finished()
        expect(await Promise.all(stored.map(({ id }) => api.settled(id)))).toEqual(stored)
        proxy.leaving('center')
        await terminate('the center', centers.at(-1))
      },
      async killServer() {
        proxy.leaving('center')
        await kill(centers.at(-1)!)
      },
      async startServer() {
        await startServer()
        proxy.back('center')
        await api.connect(finished)
      },
      async restartServer() {
        await stack.stopServer()
        await stack.startServer()
      },
      async backup() {
        // 归档包含账号和机器信息，只在内存里交给同一测试容器中的 pg_restore。
        const container = run.postgres.container
        const dump = ['exec', container, 'pg_dump', '-U', 'postgres', '-Fc', '-d', database]
        const { stdout } = await promisify(execFile)('docker', dump, {
          encoding: 'buffer',
          maxBuffer: 32 * 1024 * 1024,
        }).catch(() => {
          throw new Error('pg_dump could not back up the test database')
        })
        return async () => {
          await stack.stopServer()
          await psql(run, 'postgres', `DROP DATABASE ${database}`)
          await psql(run, 'postgres', `CREATE DATABASE ${database}`)
          expect(
            await stack.sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'"),
          ).toEqual([0])
          const args = [
            'exec',
            '-i',
            container,
            'pg_restore',
            '-U',
            'postgres',
            '-e',
            '-d',
            database,
          ]
          const restore = promisify(execFile)('docker', args)
          await Promise.all([restore, pipeline([stdout], restore.child.stdin!)]).catch(() => {
            // pg_restore 的错误有时附有失败的那一行，不能送进测试报告。
            throw new Error('pg_restore could not restore the test database')
          })
          await stack.startServer()
        }
      },
      async end() {
        await stack.stopEdge()
        await stack.stopServer()
        api.close()
      },
      async newSession(options) {
        projectId ??= (await api.createProject(machineId, agent.dir)).id
        const { id } = await api.createSession(projectId, options)
        return api.watch(id)
      },
      open: (gate) => writeFile(join(agent.dir, gate), ''),
      logged: (message) =>
        vi.waitFor(() => {
          const line = stack.edge.logs().find((line) => line.message === message)
          if (!line) throw new Error(`the edge program has not logged "${message}"`)
          return line
        }, patient),
      sql: async <T>(query: string) => (await psql(run, database, query)) as T[],
      written: () => [...centers, ...edges].map((one) => one.stdout() + one.stderr()).join(''),
    }
    await stack.startEdge(config.home, options.toolCut)
    // 第一次检测完，才知道 agent 能不能用
    const online = vi.waitFor(async () => {
      const { status, agents } = await api.machine(machineId)
      if (status !== 'online' || agents.length === 0) throw new Error('the machine is not online')
    }, patient)
    await Promise.race([online, broken])
    return stack
  } catch (error) {
    const explained = await explain(error, name, { secrets, report })
    await stop().catch(() => {})
    throw explained
  }
}

/** 比 vitest 自己的早，这样超时的也说得出经过 */
const LONGEST = 170_000

/**
 * 一个测试：起一套程序，做完 `body`，核对每次都不变的事，收拾干净。
 * 没通过的话，错误里有一个文件：线上经过了哪些消息，和两边的日志
 */
export function scene(name: string, options: Options, body: (s: Stack) => Promise<void>): void {
  test(name, async ({ onTestFinished }) => {
    const stack = await startStack(options, name)
    onTestFinished(() => stack.stop())
    const play = async () => {
      await body(stack)
      await checkAll(stack)
    }
    const late = sleep(LONGEST, undefined, { ref: false }).then(() => {
      throw new Error('the test does not end')
    })
    try {
      await Promise.race([play(), stack.broken, late])
    } catch (error) {
      throw await explain(error, name, stack)
    }
  })
}
