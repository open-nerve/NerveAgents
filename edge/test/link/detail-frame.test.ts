import { expect, it } from 'vitest'
import type { ToolDetail, ToolDetailRead, ToolContentBlock } from '@nerveagents/protocol'
import { parseEdgeToCenter } from '@nerveagents/protocol/validate'
import { detailFrame } from '../../src/link/detail-frame.js'

const request: ToolDetailRead = {
  type: 'tool_detail_read',
  requestId: 'r'.repeat(128),
  sessionId: 's'.repeat(128),
  turnId: 't'.repeat(128),
  callKey: 'k'.repeat(128),
  bindingVersion: 3,
  projectId: 'p',
  cwd: '/work',
  machineId: 'machine',
  ref: {
    driver: 'codex',
    format: 1,
    bindingVersion: 3,
    state: 'confirmed',
    threadId: 't',
    scopeId: 'scope',
    nativeTurnId: 'turn',
    itemId: 'item',
    itemType: 'commandExecution',
  },
  phase: 'history',
  remainingMs: 8000,
}
function frame(blocks: ToolContentBlock[], partial = false) {
  const detail: ToolDetail = {
    blocks,
    source: 'history',
    capturedAt: '2026-12-30T00:00:00.000Z',
    nativeCoverage: partial ? 'partial' : 'complete',
    truncated: false,
    exitCode: 7,
  }
  const result = detailFrame(request, detail)
  const raw = JSON.stringify(result)
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(256 * 1024)
  expect(parseEdgeToCenter(raw)).toEqual(result)
  expect(result.detail!.blocks.length).toBeLessThanOrEqual(10_000)
  expect(result.detail!.exitCode).toBe(7)
  expect(result).not.toHaveProperty('ref')
  expect(result).not.toHaveProperty('cwd')
  return result.detail!
}
it('小块保留原生截断和空值，控制符与双向标记明文展示，换行和制表符保留', () => {
  const result = frame(
    [
      { kind: 'arguments', state: 'present', text: 'a\u0000\u001b\u202e\n\tb' },
      { kind: 'result', state: 'empty' },
      { kind: 'error', state: 'not_received' },
    ],
    true,
  )
  expect(result).toMatchObject({
    nativeCoverage: 'partial',
    truncated: false,
    blocks: [
      { kind: 'arguments', state: 'present', text: 'a\\u0000\\u001b\\u202e\n\tb' },
      { kind: 'result', state: 'empty' },
      { kind: 'error', state: 'not_received' },
    ],
  })
})
it.each(['汉字🦀', '\\"', '\n', '\u0000'])('按真正上行字节裁剪输入输出首尾 %#', (unit) => {
  const bulk = unit.repeat(160_000)
  const result = frame([
    { kind: 'command', state: 'present', text: '开始' + bulk + '参数末尾' },
    { kind: 'output', state: 'present', text: '输出' + bulk + '结束' },
  ])
  expect(result.truncated).toBe(true)
  expect(result.nativeCoverage).toBe('complete')
  expect(result.blocks.map((b) => b.state)).toEqual([
    'present',
    'omitted',
    'present',
    'present',
    'omitted',
    'present',
  ])
  const text = result.blocks.map((b) => b.text).join('')
  expect(text).not.toContain('\ufffd')
  for (const tag of ['开始', '参数末尾', '输出', '结束']) expect(text).toContain(tag)
})
it('几万处差异只保留有界列表，仍能看到最早、最晚的改动和另一类输出', () => {
  const changes = Array.from(
    { length: 20_000 },
    (_, i) => ({ kind: 'change', state: 'present', text: 'diff ' + i }) as const,
  )
  const result = frame([...changes, { kind: 'error', state: 'present', text: 'tail' }])
  expect(result.truncated).toBe(true)
  expect(result.blocks[0]?.text).toBe('diff 0')
  expect(result.blocks.at(-2)?.text).toBe('diff 19999')
  expect(result.blocks.at(-1)?.text).toBe('tail')
  expect(result.blocks.filter((b) => b.state === 'omitted')).toEqual([
    { kind: 'change', state: 'omitted' },
  ])
})

it('最终帧预算不能拆开已经转换为可见文字的控制字符', () => {
  for (let n = 0; n < 7; n++) {
    const prefix = 'A'.repeat(n)
    const result = frame([
      { kind: 'output', state: 'present', text: prefix + '\u202e'.repeat(50000) + prefix },
    ])
    expect(result.truncated).toBe(true)
    for (const { text } of result.blocks) {
      if (text) expect(text.replaceAll('\\u202e', '')).toBe(prefix)
    }
  }
})
