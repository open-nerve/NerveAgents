// 整个边缘程序的测试共用：打包好的程序，它的本机目录，和一个照规矩接待它的中心
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'tsup'
import { expect, vi } from 'vitest'
import type { Command, DurableRecord, PromptParams } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import type { EdgeConfig } from '../src/config/config.js'
import { acquireLock } from '../src/service/lock.js'
import { prepareGeneration, activateGeneration } from '../src/store/generation.js'
import type { Fields } from '../src/log.js'
import type { StoredResult } from '../src/store/commands.js'
import config from '../tsup.config.js'
import { openOn, reader, type Fake } from './driver/helpers.js'
import type { Step } from './fake-agent/scenario.js'
import { startCenter, type Peer } from './link/helpers.js'

export const CREDENTIAL = 'credential-nobody-may-see'

/** 收拾用：一步没做成，后面的照样做，都做完了才报错 */
export async function doAll(...steps: (() => unknown)[]): Promise<void> {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw errors[0]
}

/** 收拾时的等待：比钩子的 10 秒短，等不到也轮得到后面的几步 */
export const cleaning = { timeout: 5000, interval: 10 }

/** 起进程的等待：机器忙的时候要好几秒 */
export const patient = { timeout: 30_000, interval: 10 }

// ---- 假 agent ----

export const say = (id: string, ...parts: string[]): Step => ({ do: 'message', id, parts })
export const gate = (file: string): Step => ({ do: 'gate', file })
export const NEVER = gate('never')

/** 不经过边缘程序，在一个会话里依次说完这几句，关掉。返回会话的编号 */
export async function talk(f: Fake, texts: string[], nativeSessionId?: string): Promise<string> {
  const session = await openOn(f, nativeSessionId === undefined ? {} : { nativeSessionId })
  const { until } = reader(session)
  for (const text of texts) {
    session.prompt(text)
    await until('turn_end')
  }
  await session.close()
  return session.nativeSessionId
}

// ---- 程序 ----

/** 和正式的一样打包到 `top` 里，返回能直接运行的 `cli.js` */
export async function buildProgram(top: string): Promise<string> {
  await build({ ...(config as object), outDir: join(top, 'dist'), silent: true, config: false })
  await writeFile(join(top, 'package.json'), '{"type":"module"}')
  const modules = fileURLToPath(new URL('../node_modules', import.meta.url))
  await symlink(modules, join(top, 'node_modules'))
  return join(top, 'dist/cli.js')
}

/** 用假 agent、连到 `serverUrl` 的配置。`home` 在假 agent 的目录里，跟着它一起清理 */
export const configOf = (f: Fake, serverUrl: string): EdgeConfig => ({
  home: join(f.dir, 'home'),
  serverUrl,
  machineId: 'm1',
  credential: CREDENTIAL,
  allowedRoots: [f.dir],
  insecure: true,
  idleMinutes: 10,
  codex: {
    cliPath: f.cliPath,
    // 剧本在哪里由环境变量给出，配置里没有放它们的地方
    adapterCommand: [
      '/usr/bin/env',
      ...Object.entries(f.env).map(([name, value]) => `${name}=${value}`),
      ...f.command,
    ],
  },
})

/** 把配置写成 `run` 要读的两个文件 */
export async function writeHome({ home, credential, codex, ...rest }: EdgeConfig): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 })
  await writeFile(join(home, 'config.json'), JSON.stringify({ ...rest, agents: { codex } }))
  await writeFile(join(home, 'credential'), `${credential}\n`, { mode: 0o600 })
}

export const stateDir = ({ home, machineId }: EdgeConfig, ...names: string[]) =>
  join(home, 'machines', machineId, 'v2', ...names)

/** 直接测试 runEdge 时由测试夹具代行启动入口的锁和切换。 */
export async function activeGeneration({ home, machineId }: EdgeConfig) {
  const release = await acquireLock(home)
  try {
    const ready = await prepareGeneration(home, machineId, new AbortController().signal)
    const unlock = await acquireLock(home, 'manage')
    try {
      return await activateGeneration(ready)
    } finally {
      await unlock()
    }
  } finally {
    await release()
  }
}

/** 起来了的程序，两个输出都要接着管道 */
export interface Started {
  child: ChildProcess
  stdout(): string
  /** 写到标准错误的全部 */
  stderr(): string
  /** 其中的日志 */
  logs(): ({ level: string; message: string } & Fields)[]
  exited: Promise<[code: number | null, signal: NodeJS.Signals | null]>
}

export interface Program extends Started {
  home: string
}

export function follow(child: ChildProcess): Started {
  let stdout = ''
  let stderr = ''
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    logs: () =>
      stderr
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as ReturnType<Started['logs']>[number]),
    // 输出也读完了才算
    exited: once(child, 'close') as Started['exited'],
  }
}

const programs: Program[] = []

export function startProgram(
  cli: string,
  home: string,
  nodeArgs: string[] = [],
  runArgs: string[] = [],
): Program {
  const child = spawn(process.execPath, [...nodeArgs, cli, 'run', ...runArgs], {
    env: { ...process.env, NERVEAGENTS_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const program: Program = { ...follow(child), home }
  programs.push(program)
  return program
}

/** 程序起的进程，刚起来、还什么都没做的也算：它们的环境里都有它的 `home` */
export async function startedBy(home: string): Promise<string[]> {
  const found: string[] = []
  // 多轮并发时，逐个等待数百次 /proc 读取会占满整个清理期限。
  // 分批读取并立即丢弃环境，只留下本次程序的进程号。
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name))
  const batch = 16
  for (let i = 0; i < pids.length; i += batch) {
    const matches = await Promise.all(
      pids.slice(i, i + batch).map(async (pid) => {
        const env = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '')
        return env.split('\0').includes(`NERVEAGENTS_HOME=${home}`) ? pid : undefined
      }),
    )
    for (const pid of matches) if (pid) found.push(pid)
  }
  return found
}

/**
 * 测试没走到最后的话，它们可能还在。适配器看到输入断了会自己结束，要等它：
 * 刚起来的那个会在假 agent 的目录删掉以后，又把它建出来
 */
export async function endPrograms(ended = programs.splice(0)): Promise<void> {
  for (const { child, exited } of ended) {
    child.kill('SIGKILL')
    await exited
  }
  for (const home of new Set(ended.map((program) => program.home))) {
    await vi.waitFor(async () => expect(await startedBy(home)).toEqual([]), cleaning)
  }
}

// ---- 中心 ----

type Kind = Command['kind']

/** 照规矩接待一台机器的中心：问没做完的指令，确认收到的一切。记录怎么留，和真的中心一样 */
export async function openDesk() {
  const center = await startCenter()
  const records = new Map<string, DurableRecord[]>()
  const results = new Map<string, StoredResult[]>()
  let commands = 0

  function note(
    peer: Peer,
    { commandId, ok, result, error }: { commandId: string } & StoredResult,
  ) {
    const all = results.get(commandId) ?? []
    all.push({ ok, ...(result && { result }), ...(error && { error }) })
    results.set(commandId, all)
    if (desk.confirming) peer.send({ type: 'command_result_ack', commandId })
  }

  function take(peer: Peer, data: string): void {
    const m = parseEdgeToCenter(data)
    if (m.type === 'command_result') note(peer, m)
    if (m.type === 'commands_state') m.seen.forEach((one) => note(peer, one))
    if (m.type !== 'records') return
    const all = records.get(m.sessionId) ?? []
    records.set(m.sessionId, all)
    // 确认丢了会重发，编号一样的只算一次
    all.push(...m.records.filter(({ seq }) => !all.some((record) => record.seq === seq)))
    const ackedSeq = m.records.at(-1)!.seq
    if (desk.confirming) peer.send({ type: 'records_ack', sessionId: m.sessionId, ackedSeq })
  }

  const desk = {
    url: center.url,
    center,
    /** 关掉以后收到什么都不确认 */
    confirming: true,
    /** 接下一次连接，问起这些指令 */
    async serve(...commandIds: string[]): Promise<Peer> {
      const call = await vi.waitFor(() => center.next(), patient)
      const peer = call.upgrade()
      peer.ws.on('message', (data) => take(peer, (data as Buffer).toString()))
      await peer.heard('hello')
      peer.send({ type: 'hello_ok', serverVersion: '1.2.3' })
      peer.send({ type: 'commands_pending', commandIds })
      return peer
    },
    /** 收到的记录，中心看不上的也在里面 */
    raw: (sessionId = 's1') => records.get(sessionId) ?? [],
    /** 中心留下来的：原生编号有过的、第二个结尾、不认识的审批都跳过 */
    kept(sessionId = 's1'): Pick<DurableRecord, 'turnId' | 'kind' | 'body'>[] {
      const seen = new Set<string>()
      const all = desk.raw(sessionId)
      expect(all.map(({ seq }) => seq)).toEqual(all.map((_, i) => i + 1))
      // 恢复时最后一条会再来一次。跳过的和留下的不一样，就是丢了话
      const texts = new Map<string, string>()
      for (const record of all) {
        if (record.kind !== 'agent_message') continue
        const { nativeId, body } = record
        expect(texts.get(nativeId) ?? body.text).toBe(body.text)
        texts.set(nativeId, body.text)
      }
      return all
        .filter((record) => {
          const { kind, turnId } = record
          // 新协议的每条变化都得能在测试中看到，不能把同一调用的更新当作重复审批。
          if (
            kind !== 'agent_message' &&
            kind !== 'turn_end' &&
            kind !== 'approval_requested' &&
            kind !== 'approval_resolved'
          )
            return true
          const key =
            kind === 'agent_message'
              ? record.nativeId
              : kind === 'turn_end'
                ? `end of ${turnId}`
                : `${kind} ${record.body.approvalId}`
          if (
            kind === 'approval_resolved' &&
            !seen.has(`approval_requested ${record.body.approvalId}`)
          )
            return false
          return !seen.has(key) && seen.add(key)
        })
        .map(({ turnId, kind, body }) => ({ turnId, kind, body }) as DurableRecord)
    },
    /** 等到收到过这一种记录 */
    recorded: (kind: DurableRecord['kind'], turnId = 't1', sessionId = 's1') =>
      vi.waitFor(() => {
        const found = desk.raw(sessionId).find((r) => r.kind === kind && r.turnId === turnId)
        if (!found) throw new Error(`no ${kind} for ${turnId}`)
        return found
      }, patient),
    command<K extends Kind>(
      peer: Peer,
      kind: K,
      params: Extract<Command, { kind: K }>['params'],
    ): string {
      const commandId = `c${++commands}`
      peer.send({ type: 'command', commandId, kind, params } as Command)
      return commandId
    },
    prompt(peer: Peer, f: Fake, over: Partial<PromptParams> = {}): string {
      const p = { sessionId: 's1', turnId: 't1', text: 'go', agent: 'codex' as const, cwd: f.dir }
      const lastSeq = desk.raw(over.sessionId ?? 's1').at(-1)?.seq ?? 0
      const rest = { nativeSessionId: null, options: {}, lastSeq }
      return desk.command(peer, 'prompt', { ...p, ...rest, ...over })
    },
    /** 一条指令的结果，按收到的先后 */
    results: (commandId: string) => results.get(commandId) ?? [],
    /** 等到有结果 */
    result: (commandId: string) =>
      vi.waitFor(() => {
        const [found] = desk.results(commandId)
        if (!found) throw new Error(`no result of ${commandId}`)
        return found
      }, patient),
  }
  return desk
}

export type Desk = Awaited<ReturnType<typeof openDesk>>

export const readJson = async (path: string) =>
  JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
