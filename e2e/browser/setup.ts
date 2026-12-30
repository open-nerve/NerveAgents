import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FullConfig } from '@playwright/test'

const host = '127.0.0.1'
const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'] as const
const configFile = 'NERVEAGENTS_BROWSER_DATABASES'

interface Shared {
  db: string
  postgres: number
  redis: number
  password: string
}

// 子进程的命令行、环境和输出都不能进测试报告。退出时也能同步调用。
export function run(program: string, args: string[], env = process.env): string {
  const result = spawnSync(program, args, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 15_000,
    killSignal: 'SIGKILL',
  })
  if (result.status !== 0)
    throw new Error(`${program} ${args[0]} failed in browser setup or cleanup`)
  return result.stdout.trim()
}

function container(label: string, options: { password: string } | { workers: number }): string {
  const postgres = 'password' in options
  const port = postgres ? '5432' : '6379'
  const health = postgres ? 'pg_isready -h 127.0.0.1 -U postgres' : 'redis-cli ping | grep -q PONG'
  // 只公开给本机，端口由 Docker 分配。初始化 PostgreSQL 时仅接受本地套接字连接。
  return run(
    'docker',
    [
      'run',
      '--detach',
      '--rm',
      '--label',
      label,
      '--log-driver',
      'none',
      '--publish',
      `${host}::${port}`,
      '--health-cmd',
      health,
      '--health-interval',
      '1s',
      ...(postgres
        ? [
            ...(process.env['NA_TEST_UPGRADE'] === '1'
              ? ['--mount', 'type=volume,dst=/var/lib/postgresql']
              : ['--tmpfs', '/var/lib/postgresql']),
            '--env',
            'POSTGRES_PASSWORD',
            'postgres:18',
          ]
        : ['--tmpfs', '/data', 'redis:8', 'redis-server', '--databases', String(options.workers)]),
    ],
    postgres ? { ...process.env, POSTGRES_PASSWORD: options.password } : process.env,
  )
}

async function portOf(id: string, port: number): Promise<number> {
  const format = `{{.State.Health.Status}} {{(index (index .NetworkSettings.Ports "${port}/tcp") 0).HostPort}}`
  const until = Date.now() + 30_000
  do {
    const [state, exposed] = run('docker', ['inspect', '--format', format, id]).split(' ')
    if (state === 'healthy' && Number(exposed)) return Number(exposed)
    await sleep(200)
  } while (Date.now() < until)
  throw new Error('the browser test database is not ready')
}

// 异常退出时也要收拾本进程的资源。一个退出处理器出错不能妨碍其他处理器。
export function guard(clear: () => void) {
  const onExit = () => {
    try {
      clear()
    } catch {
      process.exitCode = 1
      process.stderr.write('browser test cleanup failed\n')
    }
  }
  const interrupt = () => process.exit(130)
  process.once('exit', onExit)
  for (const signal of signals) process.once(signal, interrupt)
  return () => {
    for (const signal of signals) process.off(signal, interrupt)
    clear()
    process.off('exit', onExit)
  }
}

// Docker 增删网卡会打断 Chromium 的连接，整轮只在浏览器启动前和退出后做。
export default async function setup({ workers }: FullConfig) {
  const label = `nerveagents.browser=${randomUUID()}`
  const dir = mkdtempSync(join(tmpdir(), 'nerveagents-browser-db-'))
  const file = join(dir, 'databases')
  const clear = guard(() => {
    try {
      // 即使容器只启动了一半，也能按本轮随机标记找到。
      const owned = run('docker', ['ps', '-aq', '--no-trunc', '--filter', `label=${label}`])
      if (owned) run('docker', ['rm', '--force', '--volumes', ...owned.split('\n')])
    } finally {
      delete process.env[configFile]
      rmSync(dir, { recursive: true, force: true })
    }
  })

  try {
    const password = randomUUID()
    const db = container(label, { password })
    const cache = container(label, { workers })
    const [postgres, redis] = await Promise.all([portOf(db, 5432), portOf(cache, 6379)])
    // Playwright 只传文件位置，不能把数据库密码放进所有子进程继承的环境。
    const shared: Shared = { db, postgres, redis, password }
    writeFileSync(file, JSON.stringify(shared), { mode: 0o600 })
    process.env[configFile] = file
    return clear
  } catch (error) {
    clear()
    throw error
  }
}

export function readSettings(): Shared {
  const file = process.env[configFile]
  if (!file) throw new Error('missing browser test database setup')
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 解析错误可能带上原文。
    throw new Error('cannot read browser test database settings')
  }
}

// 每例新建 PostgreSQL 库。并行进程各占一个 Redis 逻辑库。
// Redis 的发布订阅频道跨库，实时消息仍由中心按会话编号分发。
export function databases(slot: number) {
  const { db, postgres, redis, password } = readSettings()
  const name = 'test_' + randomUUID().replaceAll('-', '')
  const url = new URL(`postgres://${host}:${postgres}/${name}?sslmode=disable`)
  url.username = 'postgres'
  url.password = password
  run('docker', ['exec', db, 'createdb', '-U', 'postgres', name])
  return {
    // 备份仅在内存里按标记检查，不落文件，失败时不传递原文或参数。
    hasInDump(markers: string[]) {
      const dump = run('docker', ['exec', db, 'pg_dump', '-U', 'postgres', '--data-only', name])
      return markers.map((m) => dump.includes(m))
    },
    env: { NA_DATABASE_URL: url.href, NA_REDIS_URL: `redis://${host}:${redis}/${slot}` },
    async close() {
      run('docker', ['exec', db, 'dropdb', '-U', 'postgres', '--force', name])
    },
  }
}
