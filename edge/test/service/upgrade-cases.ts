import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import type { EdgeToCenter } from '@nerveagents/protocol'

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

// 固定首版的磁盘输入。升级测试改用新版写入器以后，这里仍要能建出原来的三个目录。
export async function writeLegacyMachine(home: string, machineId: string) {
  const root = join(home, 'machines', machineId)
  for (const dir of ['spool', 'turns', 'commands']) {
    await mkdir(join(root, dir), { recursive: true, mode: 0o700 })
  }
  const save = (path: string, ...rows: object[]) =>
    writeFile(join(root, path), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', {
      mode: 0o600,
      flag: 'wx',
    })
  const at = '2026-12-28T00:00:00.000Z'
  const approval = (approvalId: string) => ({
    approvalId,
    toolKind: 'read',
    title: '读取样本',
    detail: {},
    options: [{ optionId: 'once', kind: 'allow_once', label: '允许一次' }],
  })
  // 已全部确认的会话只剩文件头。另两份文件在最后一次确认后又追加过记录。
  await save('spool/synced.jsonl', { version: 1, next: 26, lastEnd: 'done' })
  await save(
    'spool/tail.jsonl',
    { version: 1, next: 13, lastEnd: 'prior' },
    { seq: 13, kind: 'approval_requested', turnId: 'closed', at, body: approval('granted') },
    {
      seq: 14,
      kind: 'approval_resolved',
      turnId: 'closed',
      at,
      body: { approvalId: 'granted', outcome: 'answered', optionId: 'once' },
    },
    { seq: 15, kind: 'turn_end', turnId: 'closed', at, body: { reason: 'completed' } },
  )
  const text = '样本-' + machineId
  await save(
    'spool/live.jsonl',
    { version: 1, next: 6, lastEnd: 'previous' },
    { seq: 6, kind: 'agent_message', turnId: 'open', at, nativeId: 'fragment', body: { text } },
    { seq: 7, kind: 'approval_requested', turnId: 'open', at, body: approval('waiting') },
  )
  await save('commands/finished.json', {
    version: 1,
    state: 'done',
    result: { ok: true, result: { nativeSessionId: 'past-' + machineId } },
  })
  await save('commands/started.json', { version: 1, state: 'running', turnId: 'open' })
  await save('turns/live.json', {
    version: 1,
    turnId: 'open',
    agent: 'codex',
    cwd: join(home, 'missing'),
    nativeSessionId: 'active-' + machineId,
    options: {},
    lastSeq: 5,
    promptHash: digest('提问'),
    nativeIds: [{ nativeId: 'fragment', length: text.length, hash: digest(text) }],
    pendingApprovals: ['waiting'],
  })
  return root
}

// 只读核对另一台机器和受保护的旧根。即使字节相同，也要能查出替换、改权和新增硬链接。
export async function machineSnapshot(root: string) {
  const entries = []
  for (const name of ['.', ...(await readdir(root, { recursive: true })).sort()]) {
    const path = join(root, name)
    const info = await lstat(path, { bigint: true })
    const { dev, ino, mode, uid, gid, nlink, mtimeNs } = info
    const hash = info.isFile() ? digest(await readFile(path)) : undefined
    entries.push({ name, dev, ino, mode, uid, gid, nlink, mtimeNs, hash })
  }
  return entries
}

// 只接收回环中心实际收到的包。按会话分别核对，不能给记录排序或去重。
export function expectLegacyUpload(received: EdgeToCenter[], machineId: string) {
  const sent = received.filter((m) => m.type === 'records')
  const records = (id: string) => sent.flatMap((m) => (m.sessionId === id ? m.records : []))
  const live = records('live')
  const tail = records('tail')
  const at = '2026-12-28T00:00:00.000Z'
  const card = {
    title: '读取样本',
    toolKind: 'read',
    detail: {},
    options: [{ optionId: 'once', label: '允许一次', kind: 'allow_once' }],
  }
  expect(live[0], '第六号仍属于原消息').toEqual({
    seq: 6,
    at,
    turnId: 'open',
    kind: 'agent_message',
    nativeId: 'fragment',
    body: { text: '样本-' + machineId },
  })
  expect(tail, '旧审批与未确认结尾').toEqual([
    {
      seq: 13,
      at,
      turnId: 'closed',
      kind: 'approval_requested',
      body: { approvalId: 'granted', ...card },
    },
    {
      seq: 14,
      at,
      turnId: 'closed',
      kind: 'approval_resolved',
      body: { approvalId: 'granted', outcome: 'answered', optionId: 'once' },
    },
    { seq: 15, at, turnId: 'closed', kind: 'turn_end', body: { reason: 'completed' } },
  ])
  expect(live[1]).toEqual({
    seq: 7,
    at,
    turnId: 'open',
    kind: 'approval_requested',
    body: { approvalId: 'waiting', ...card },
  })
  // 工程目录特意缺失，首版恢复只应补失效、提示和中断结尾。
  expect(live.slice(2), '原审批必须排在恢复记录前').toMatchObject([
    {
      seq: 8,
      turnId: 'open',
      kind: 'approval_resolved',
      body: { approvalId: 'waiting', outcome: 'expired' },
    },
    { seq: 9, turnId: 'open', kind: 'notice', body: { code: 'dir_not_found' } },
    { seq: 10, turnId: 'open', kind: 'turn_end', body: { reason: 'interrupted' } },
  ])
  expect([...new Set(sent.map((m) => m.sessionId))].sort()).toEqual(['live', 'tail'])
  expect(
    received.findLastIndex((m) => m.type === 'records'),
    '先补记录再对账',
  ).toBeLessThan(received.findIndex((m) => m.type === 'commands_state'))
  expect(
    received.filter((m) => m.type === 'commands_state' || m.type === 'command_result'),
    '按原指令号对账',
  ).toEqual([
    {
      type: 'commands_state',
      seen: [
        { commandId: 'started', ok: true, result: { nativeSessionId: 'active-' + machineId } },
        { commandId: 'finished', ok: true, result: { nativeSessionId: 'past-' + machineId } },
      ],
      running: [],
      unseen: ['unseen'],
    },
  ])
  return { live, tail }
}
