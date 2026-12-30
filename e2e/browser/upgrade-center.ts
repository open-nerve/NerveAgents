// 测试用 HTTPS 入口始终不变。切换期间无中心可写，旧 Edge 和旧网页自己重连。
import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { cpSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { test } from '@playwright/test'
import { entrance, within } from './center.js'
import { guard, readSettings, run } from './setup.js'

const current = fileURLToPath(new URL('../dist/browser/', import.meta.url))
const host = '127.0.0.1'
const binary = (root: string) => join(root, 'nerveagents-server')

// 保留旧列的全部内容和重复次数。库中有登录和机器登记信息，禁止在断言输出中展开。
const oldTables = [
  'schema_info',
  'account',
  'web_session',
  'enroll_code',
  'machine',
  'project',
  'session',
  'turn',
  'record',
  'approval',
  'command',
  'idempotency_key',
  'session_tombstone',
]
const additions: Record<string, string[]> = {
  session: ['revision'],
  turn: ['revision', 'tool_mode', 'tool_incomplete'],
  record: ['revision'],
  approval: ['revision', 'segment_id', 'call_key', 'pending_call_key'],
}

function database(slot: number, root: string) {
  const { db, postgres, redis, password } = readSettings()
  const id = randomUUID().replaceAll('-', '')
  const source = 'na_source_' + id
  const candidate = 'na_upgrade_' + id
  const serving = 'na_browser_' + id
  const discarded = 'na_discarded_' + id
  const repaired = 'na_repaired_' + id
  const exec = (...args: string[]) => run('docker', ['exec', db, ...args])
  const sql = (name: string, text: string) =>
    exec('psql', '-XAtq', '-U', 'postgres', '-d', name, '-v', 'ON_ERROR_STOP=1', '-c', text)
  const oid = (name: string) =>
    sql('postgres', `SELECT oid FROM pg_database WHERE datname='${name}'`)
  const url = (name: string) => {
    const conn = new URL(`postgres://${host}:${postgres}/${name}?sslmode=disable`)
    conn.username = 'postgres'
    conn.password = password
    return conn.href
  }
  const snapshot = (name: string, schema: 'projection' | 2 | 3) => {
    const tables = [...oldTables]
    if (schema !== 'projection') tables.push('goose_db_version')
    if (schema === 3)
      tables.push('record_receipt', 'tool_call', 'tool_segment', 'tool_scope', 'tool_scope_turn')
    const statements = tables.map((table) => {
      const exclude =
        schema === 'projection'
          ? (additions[table]?.map((column) => `-'${column}'`).join('') ?? '')
          : ''
      return `SELECT coalesce(jsonb_agg(v ORDER BY v),'[]') FROM (SELECT to_jsonb(t)${exclude} v FROM ${table} t) copy`
    })
    statements.push('SELECT last_value,is_called FROM record_id_seq')
    if (schema !== 'projection')
      statements.push('SELECT last_value,is_called FROM goose_db_version_id_seq')
    return sql(name, statements.join(';'))
  }
  const storage = run('docker', [
    'inspect',
    '--format',
    '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Type}}{{end}}{{end}}',
    db,
  ])
  const durable = sql(
    'postgres',
    "SELECT current_setting('fsync')='on' AND current_setting('synchronous_commit')='on' AND current_setting('full_page_writes')='on'",
  )
  if (storage !== 'volume' || durable !== 't')
    throw new Error('PostgreSQL is not using a persistent volume and durable defaults')
  exec('createdb', '-U', 'postgres', source)
  let active = source
  // 只有已经退出且无其他客户端的库可作为来源。备份期间只读，完成后封住连接。
  const clone = (to: string, schema: 2 | 3) => {
    const from = active
    if (
      sql(
        'postgres',
        `SELECT count(*) FROM pg_stat_activity WHERE datname='${from}' AND backend_type='client backend'`,
      ) !== '0' ||
      sql(from, 'SELECT max(version_id) FROM goose_db_version') !== String(schema)
    )
      throw new Error('Unexpected source version or active database client')
    sql('postgres', `ALTER DATABASE ${from} SET default_transaction_read_only=on`)
    if (sql(from, 'SHOW transaction_read_only') !== 'on') throw new Error('Source is not frozen')
    const original = snapshot(from, schema)
    exec('createdb', '-U', 'postgres', to)
    exec(
      'sh',
      '-ec',
      `umask 077
        f=$(mktemp)
        trap 'rm -f -- "$f"' EXIT
        pg_dump -U postgres -Fc -d "$1" >"$f"
        pg_restore -U postgres --exit-on-error -d "$2" "$f"`,
      'restore',
      from,
      to,
    )
    sql('postgres', `ALTER DATABASE ${from} ALLOW_CONNECTIONS false`)
    if (snapshot(to, schema) !== original || oid(to) === oid(from))
      throw new Error(
        'Backup did not restore all rows and both sequences in an independent database',
      )
    return original
  }
  return {
    env: () => ({ NA_DATABASE_URL: url(active), NA_REDIS_URL: `redis://${host}:${redis}/${slot}` }),
    sql: (text: string) => sql(active, text),
    migrate(rollback: boolean) {
      if (active !== source)
        throw new Error('Cannot return to the old database after starting the new center')
      const frozen = clone(candidate, 2)
      const original = snapshot(candidate, 'projection')
      run(binary(root), ['migrate-only'], {
        NA_DATABASE_URL: url(candidate),
        NA_SOURCE_OID: oid(source),
        NA_CANDIDATE_OID: oid(candidate),
      })
      if (
        sql(candidate, 'SELECT max(version_id) FROM goose_db_version') !== '3' ||
        snapshot(candidate, 'projection') !== original
      )
        throw new Error('Migration changed legacy data or the record sequence')
      if (rollback) {
        // 预演只运行迁移。原库和候选库都没开始接活，两机仍在旧版。
        sql('postgres', `ALTER DATABASE ${candidate} ALLOW_CONNECTIONS false`)
        sql('postgres', `ALTER DATABASE ${candidate} RENAME TO ${discarded}`)
        sql('postgres', `ALTER DATABASE ${source} RESET default_transaction_read_only`)
        sql('postgres', `ALTER DATABASE ${source} ALLOW_CONNECTIONS true`)
        if (sql(source, 'SHOW transaction_read_only') !== 'off' || snapshot(source, 2) !== frozen)
          throw new Error('Rollback did not select the unmodified writable database')
        return
      }
      sql('postgres', `ALTER DATABASE ${candidate} RENAME TO ${serving}`)
      active = serving
    },
    repair() {
      if (active !== serving) throw new Error('Expected a running-version source for repair')
      clone(repaired, 3)
      active = repaired
    },
    async close() {
      for (const name of [repaired, serving, candidate, source, discarded])
        exec('dropdb', '-U', 'postgres', '--force', '--if-exists', name)
    },
  }
}

export async function switchingCenter(old: string, undo: (() => Promise<void>)[]) {
  const dir = mkdtempSync(join(tmpdir(), 'nerveagents-upgrade-'))
  const password = randomUUID()
  const cert = join(dir, 'cert')
  const clear = guard(() => rmSync(dir, { recursive: true, force: true }))
  undo.push(async () => clear())
  run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    `subjectAltName=IP:${host}`,
    '-keyout',
    join(dir, 'key'),
    '-out',
    cert,
  ])
  // 每轮都在独立副本中挂接首版网页，防止普通测试意外使用旧资源或写回构建目录。
  const next = join(dir, 'candidate')
  const copy = { recursive: true, force: false, errorOnExist: true }
  cpSync(current, next, copy)
  const source = join(old, 'web')
  const target = join(next, 'web', 'previous')
  const names = [
    'index.html',
    ...readdirSync(join(source, 'assets')).map((file) => 'assets/' + file),
  ]
  const manifest = names
    .map(
      (file) =>
        createHash('sha256')
          .update(readFileSync(join(source, file)))
          .digest('hex') +
        '  ' +
        file +
        '\n',
    )
    .join('')
  cpSync(source, target, copy)
  writeFileSync(join(target, 'SHA256SUMS'), manifest, { flag: 'wx' })
  const db = database(test.info().parallelIndex, next)
  undo.push(db.close)
  let backend = 0
  const url = (await entrance(dir, () => backend, undo)) + '/upgrade'
  async function start(root: string, version: string) {
    if (backend) throw new Error('Refusing parallel writes')
    const child = spawn(binary(root), [], {
      env: {
        ...db.env(),
        HOME: dir,
        TMPDIR: dir,
        NA_PUBLIC_URL: url,
        NA_LISTEN_ADDR: host + ':0',
        NA_INITIAL_PASSWORD: password,
      },
      cwd: dir,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const kill = guard(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    })
    const ended = new Promise<number | null>((resolve) => child.once('close', resolve))
    let stopped = false
    async function stop() {
      if (stopped) return
      stopped = true
      backend = 0
      try {
        if (!child.kill('SIGTERM') || (await within(ended, 32000, 'Center stop timeout')) !== 0)
          throw new Error('Upgrade center did not exit cleanly')
      } finally {
        kill()
      }
    }
    undo.push(stop)
    backend = await within(
      new Promise<number>((resolve, reject) => {
        const failed = () => reject(new Error('Center not ready or wrong build version'))
        child.on('error', failed)
        void ended.then(failed)
        createInterface({ input: child.stderr }).on('line', (line) => {
          try {
            const status = JSON.parse(line)
            if (status.msg === 'server listening') {
              if (status.version !== version) return failed()
              resolve(Number(status.address.split(':')[1]))
            }
          } catch {
            failed()
          }
        })
      }),
      30000,
      'Center startup timeout',
    )
    return stop
  }
  let stop = await start(old, '0.1.0')
  return {
    url,
    cert,
    password,
    sql: db.sql,
    freeze: () => stop(),
    async rollback() {
      if (backend) throw new Error('Old center still running')
      db.migrate(true)
      stop = await start(old, '0.1.0')
    },
    async repair() {
      if (backend) throw new Error('Current center still running')
      db.repair()
      stop = await start(next, '0.1.1')
    },
    async upgrade() {
      if (backend) throw new Error('Old center still running')
      db.migrate(false)
      stop = await start(next, '0.1.1')
    },
  }
}
