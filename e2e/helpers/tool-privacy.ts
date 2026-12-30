// 特意与正常字段、账号和目录无关。读取真实队列、恢复标记、中心存储和可留存的故障材料。
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from 'vitest'
import { stateDir } from '../../edge/test/edge-helpers.js'
import { explain } from './report.js'
import type { Stack } from './stack.js'

const privateText = /fixture-(?:title|input|output|error)/
const approval = 'fixture-approval'
const visible = (text: string) => privateText.test(text) || text.includes(approval)

export async function diskClean(s: Stack, requireMarker: boolean) {
  let marks = 0
  for (const area of ['turns', 'commands', 'spool']) {
    const dir = stateDir(s.config, area)
    for (const file of await readdir(dir)) {
      if (area === 'turns' && file.endsWith('.json')) marks++
      const text = await readFile(join(dir, file), 'utf8')
      expect(visible(text), area + ' contains detail').toBe(false)
    }
  }
  if (requireMarker) expect(marks, 'active marker').toBe(1)
}

export async function checkPrivacy(s: Stack, profile: 'approved' | 'command' | 'failure') {
  // 确保这次实际写入原生历史的内容能被检测到。只有原审批允许在中心保留审批标记。
  const markers =
    profile === 'failure'
      ? ['fixture-title', 'runner --password fixture-input --check', 'fixture-error']
      : ['fixture-title', 'fixture-input-first', 'fixture-output-first']
  const files = join(s.agent.dir, 'state', 'sessions')
  const native = (
    await Promise.all((await readdir(files)).map((file) => readFile(join(files, file), 'utf8')))
  ).join('\n')
  for (const marker of markers)
    expect(native.includes(marker) && visible(marker), 'fixture in original history').toBe(true)
  const approvals = profile === 'approved' ? 1 : 0
  if (approvals) markers.push(approval)
  const report = join(s.agent.dir, 'reports')
  const previews =
    profile === 'failure' ? ['fixture: call', 'runner --password *** --check'] : ['printf first…']
  const sample = [...markers, ...previews].join(' ')
  const failure = await explain(new Error(sample), 'check', s, [sample], report)
  const saved = await readFile(join(report, 'check.log'), 'utf8')
  expect(saved.startsWith('check\n')).toBe(true)
  for (const preview of previews)
    expect((saved + failure.stack).includes(preview), 'preview in failure report').toBe(false)
  expect(visible(saved + failure.stack), 'fixture in failure report').toBe(false)
  const logs = s.written() + s.link.trace() + s.report()
  expect(visible(logs), 'fixture in log').toBe(false)
  for (const preview of previews) expect(logs.includes(preview), 'preview in log').toBe(false)
  const detail = [
    ...s.link.passed('edge', 'tool_detail_result'),
    ...s.link.passed('center', 'tool_detail_read'),
    ...s.link.passed('center', 'tool_detail_cancel'),
  ]
  expect(visible(JSON.stringify(detail)), 'fixture in detail trace').toBe(false)
  const records = s.link.passed('edge', 'records').flatMap((m) => m.records)
  for (const row of records) {
    const value = JSON.stringify(row)
    expect(privateText.test(value), 'tool content in durable record').toBe(false)
    if (row.kind !== 'approval_requested')
      expect(value.includes(approval), 'approval outside card').toBe(false)
  }
  expect(
    privateText.test(JSON.stringify([s.link.uploads, s.api.pushes])),
    'detail in upload or push',
  ).toBe(false)
  await diskClean(s, false)
  // SQL 只返回计数。测试失败时也不把任何库内原文带出。
  const tables = [
    'session',
    'turn',
    'command',
    'approval',
    'record_receipt',
    'tool_scope',
    'tool_scope_turn',
    'tool_segment',
    'tool_call',
    'idempotency_key',
  ]
  const scan = tables
    .map((t) => 'SELECT to_jsonb(r)::text AS value, false AS card FROM ' + t + ' r')
    .join(' UNION ALL ')
  const audit = await s.sql<number[]>(`WITH data AS (
   ${scan}
   UNION ALL SELECT to_jsonb(r)::text AS value, kind='approval_requested' AS card FROM record r
 ) SELECT json_build_array(
  count(*) FILTER (WHERE value ~ 'fixture-(title|input|output|error)'),
  count(*) FILTER (WHERE card AND value LIKE '%fixture-approval%'),
  count(*) FILTER (WHERE NOT card AND value LIKE '%fixture-approval%')
 ) FROM data`)
  expect(audit).toEqual([[0, approvals, 0]])
}
