// 一套真实的程序：中心、边缘程序、中间的代理和登录好的浏览器，只有 agent 是假的
import { execFile, spawn } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { inject, test, vi } from 'vitest'
import type { ChosenOptions, Session } from '@nerveagents/protocol'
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
import { checkAll } from './check.js'
import { startProxy, type Proxy } from './flaky-proxy.js'
import type { Run } from './run.js'

const SERVER = fileURLToPath(new URL('../dist/nerveagents-server', import.meta.url))
export const CLI = fileURLToPath(new URL('../../edge/dist/cli.js', import.meta.url))

/** 做完一个工具调用。前面那句话到这里才算说完，才有记录 */
export const work = (id: string): Step => ({
  ...{ do: 'tool', id, kind: 'execute', titles: ['查看文件'], status: 'completed' },
})

export interface Options {
  scenario?: Scenario
  /** 边缘程序的配置里和平时不同的几项 */
  config?: Partial<EdgeConfig>
  /** 这个测试里两边本来就该有的警告 */
  warnings?: string[]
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
  startEdge(home?: string): Promise<void>
  stopServer(): Promise<void>
  /** 地址和原来的一样，浏览器也连上了 */
  startServer(): Promise<void>
  restartServer(): Promise<void>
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
  /** 两边写到标准错误的全部 */
  logs(): { center: string; edge: string }
  /** 不能出现在日志里的 */
  secrets: string[]
  warnings: string[]
  /** 线上经过的和两边的日志，没通过时看 */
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

export async function startStack(options: Options = {}): Promise<Stack> {
  const { scenario = {}, config: over, warnings = [] } = options
  const run = inject('run')
  const { port, release } = await claimPort(run)
  const url = `http://127.0.0.1:${port}`
  const database = `test_${randomUUID().replaceAll('-', '')}`
  const password = randomUUID()
  const undo: (() => unknown)[] = [release]
  const centers: Started[] = []
  const edges: Program[] = []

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

  async function browser(withPassword: string): Promise<Api> {
    const one = createApi(url, fault)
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
    }
    const child = spawn(SERVER, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const center = follow(child)
    centers.push(center)
    guard('the center', center)
    const ready = vi.waitFor(async () => {
      if (!(await fetch(`${url}/healthz`)).ok) throw new Error('the center is not ready')
    }, patient)
    await Promise.race([ready, broken])
  }

  const report = () =>
    [
      ...['==== between the edge and the center ====', link?.trace()],
      ...centers.flatMap((center) => ['==== the center ====', center.stderr()]),
      ...edges.flatMap((edge) => ['==== the edge program ====', edge.stderr()]),
    ].join('\n')
  let link: Proxy | undefined

  const stop = () => doAll(...undo.splice(0).reverse())

  try {
    await psql(run, 'postgres', `CREATE DATABASE ${database}`)
    undo.push(() => psql(run, 'postgres', `DROP DATABASE ${database} WITH (FORCE)`))
    undo.push(async () => {
      for (const center of centers) {
        expected.add(center)
        center.child.kill('SIGKILL')
        await center.exited
      }
    })
    await startServer()
    const api = await browser(password)
    const { machineId, credential } = await api.enroll((await api.createCode()).code)

    const proxy = (link = await startProxy(url, fault))
    undo.push(() => proxy.close())
    // 真实的适配器也不会马上退出：边缘程序不等它的话，最后就看得到
    const agent = await fakeAgent({ linger: 300, ...scenario })
    undo.push(() => agent.cleanup())
    const config = { ...configOf(agent, proxy.url), machineId, credential, ...over }
    await writeHome(config)
    undo.push(() => {
      edges.forEach((edge) => expected.add(edge))
      return endPrograms(edges)
    })

    let projectId: string | undefined
    const stack: Stack = {
      ...{ api, password, browser, machineId, agent, config, warnings, broken, report, stop },
      link: proxy,
      secrets: [password, credential, run.postgres.password],
      get edge() {
        return edges.at(-1)!
      },
      async startEdge(home = config.home) {
        const edge = startProgram(CLI, home)
        edges.push(edge)
        guard('the edge program', edge)
      },
      stopEdge: (edge = edges.at(-1)) => terminate('the edge program', edge),
      async killEdge() {
        const { child, exited } = stack.edge
        expected.add(stack.edge)
        child.kill('SIGKILL')
        await exited
      },
      stopServer: () => terminate('the center', centers.at(-1)),
      async startServer() {
        await startServer()
        await api.connect()
      },
      async restartServer() {
        await stack.stopServer()
        await stack.startServer()
      },
      async end() {
        await stack.stopEdge()
        api.close()
        await stack.stopServer()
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
      logs: () => ({
        center: centers.map((center) => center.stderr()).join(''),
        edge: edges.map((edge) => edge.stderr()).join(''),
      }),
    }
    await stack.startEdge()
    // 第一次检测完，才知道 agent 能不能用
    const online = vi.waitFor(async () => {
      const { status, agents } = await api.machine(machineId)
      if (status !== 'online' || agents.length === 0) throw new Error('the machine is not online')
    }, patient)
    await Promise.race([online, broken])
    return stack
  } catch (error) {
    console.error(report())
    await stop().catch(() => {})
    throw error
  }
}

/**
 * 一个测试：起一套程序，做完 `body`，核对每次都不变的事，收拾干净。
 * 没通过的话，打出线上经过了哪些消息，和两边的日志
 */
export function scene(name: string, options: Options, body: (s: Stack) => Promise<void>): void {
  test(name, async ({ onTestFinished, onTestFailed }) => {
    const stack = await startStack(options)
    onTestFinished(() => stack.stop())
    onTestFailed(() => console.error(stack.report()))
    const play = async () => {
      await body(stack)
      await checkAll(stack)
    }
    await Promise.race([play(), stack.broken])
  })
}
