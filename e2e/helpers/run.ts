// 一次运行共用的：一个临时目录，一个 PostgreSQL，一个 Redis。不管怎么结束，什么都不留下
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { GenericContainer, Wait } from 'testcontainers'
import type { TestProject } from 'vitest/node'

export interface Run {
  /** 里面还有占着的端口，见 `claimPort` */
  dir: string
  /** 没通过的测试把经过写在这里，留到下次跑之前 */
  reports: string
  /** 起中心的时候带上，最后靠它看有没有留下的 */
  mark: Record<string, string>
  postgres: { container: string; host: string; password: string }
  redis: string
}

declare module 'vitest' {
  export interface ProvidedContext {
    run: Run
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const reports = fileURLToPath(new URL('../dist/failed', import.meta.url))
  rmSync(reports, { recursive: true, force: true })
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'nerveagents-e2e-')))
  // 名字先定好，正在启动的时候也收拾得了
  const containers = ['postgres', 'redis'].map((name) => `${basename(dir)}-${name}`)
  process.on('exit', () => clear(dir, containers))
  // 按了 Ctrl-C 也要走上面那一步。不能指望 ryuk：它可能是和别的项目共用的，要等那边也结束
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130))

  const password = randomUUID()
  const [postgres, redis] = await Promise.all([
    new GenericContainer('postgres:18')
      .withName(containers[0]!)
      .withEnvironment({ POSTGRES_PASSWORD: password })
      .withCommand(['postgres', '-c', 'max_connections=300', '-c', 'fsync=off'])
      .withTmpFs({ '/var/lib/postgresql': 'rw' })
      .withExposedPorts(5432)
      // 初始化的时候先起过一次
      .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
      .start(),
    new GenericContainer('redis:8')
      .withName(containers[1]!)
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start(),
  ])
  // 测试和它们起的每个程序都继承它：临时目录全在里面，收拾的时候也靠它认出是谁
  process.env['TMPDIR'] = dir
  project.provide('run', {
    ...{ dir, reports, mark: { NERVEAGENTS_E2E: dir } },
    postgres: {
      container: postgres.getId(),
      host: `${postgres.getHost()}:${postgres.getFirstMappedPort()}`,
      password,
    },
    redis: `redis://${redis.getHost()}:${redis.getFirstMappedPort()}`,
  })
  return async () => {
    // 先看：数据库一停，留下的中心多半自己就退出了
    const processes = ['NERVEAGENTS_HOME', 'NERVEAGENTS_E2E']
      .flatMap((name) => startedIn(`${name}=${dir}`))
      .map((pid) => `process ${pid}`)
    await Promise.all([postgres.stop(), redis.stop()])
    containers.splice(0)
    const left = [...processes, ...readdirSync(dir)]
    if (left.length > 0) throw new Error(`the tests have left something: ${left.join(', ')}`)
  }
}

/** 环境里有这个的进程 */
function startedIn(mark: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, 'utf8').includes(mark)
      } catch {
        return false // 别的用户的，或者刚好没了
      }
    })
    .map(Number)
}

/** 程序正在退出，只能做不用等的事 */
function clear(dir: string, containers: string[]): void {
  const mark = `TMPDIR=${dir}`
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let left = startedIn(mark); left.length > 0; left = startedIn(mark)) {
    for (const pid of left) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // 刚好自己没了
      }
    }
    Atomics.wait(pause, 0, 0, 10)
  }
  rmSync(dir, { recursive: true, force: true })
  if (containers.length === 0) return
  try {
    execFileSync('docker', ['rm', '--force', '--volumes', ...containers], { stdio: 'ignore' })
  } catch {
    // 还没建出来的也算
  }
}
