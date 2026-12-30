import { describe, expect, it } from 'vitest'
import type { ToolDetail, ToolItemType } from '@nerveagents/protocol'
import { historyContent, RuntimeContent } from '../../src/driver/acp/tool-content.js'
import type { ToolActivity } from '../../src/driver/types.js'

const command = {
  type: 'commandExecution',
  status: 'completed',
  command: 'INPUT_MARK',
  aggregatedOutput: 'OUTPUT_MARK',
  exitCode: 0,
  durationMs: 23,
}
const external = {
  type: 'mcpToolCall',
  status: 'completed',
  server: 'test',
  tool: 'sample',
  arguments: { input: 'INPUT_MARK' },
}
function content(detail: ToolDetail, kind: string) {
  return detail.blocks.filter((b) => b.kind === kind).map((b) => b.text ?? b.state)
}
const displayed = (detail: ToolDetail) => detail.blocks.map((b) => b.text ?? '').join('')
const bytes = (detail: ToolDetail) => Buffer.byteLength(displayed(detail))

describe('原生历史只读指定字段', () => {
  it('执行命令和文件读取，输入与输出分别核对', () => {
    const detail = historyContent({
      ...command,
      other: 'OTHER_MARK',
      cwd: 'CWD_MARK',
      commandActions: [{ type: 'read', path: 'FILE_MARK' }],
    })!
    expect(detail).toStrictEqual({
      source: 'history',
      capturedAt: expect.any(String),
      nativeCoverage: 'unknown',
      truncated: false,
      exitCode: 0,
      durationMs: 23,
      blocks: [
        { kind: 'command', state: 'present', text: 'INPUT_MARK' },
        { kind: 'output', state: 'present', text: 'OUTPUT_MARK' },
      ],
    })
    expect(new Date(detail.capturedAt).toISOString()).toBe(detail.capturedAt)
    const read = historyContent({
      ...command,
      command: 'cat test',
      aggregatedOutput: 'ORIGINAL_MARK',
    })!
    expect(content(read, 'command')).toStrictEqual(['cat test'])
    expect(content(read, 'output')).toStrictEqual(['ORIGINAL_MARK'])
  })

  it.each([7, -1])('失败退出或主动取消的原样退出码 %i，null 不能当作空输出', (exitCode) => {
    const detail = historyContent({
      ...command,
      status: 'failed',
      exitCode,
      aggregatedOutput: null,
      durationMs: null,
    })!
    expect(detail.exitCode).toBe(exitCode)
    expect(detail.durationMs).toBeUndefined()
    expect(detail.nativeCoverage).toBe('partial')
    expect(content(detail, 'output')).toStrictEqual(['missing'])
    expect(content(historyContent({ ...command, aggregatedOutput: '' })!, 'output')).toStrictEqual([
      'empty',
    ])
  })

  it('已结束的目标才读取，损坏的数字字段不进入协议', () => {
    for (const status of ['inProgress', 'invalid', null])
      expect(historyContent({ ...command, status })).toBeUndefined()
    expect(historyContent({ ...command, type: 'other' })).toBeUndefined()
    const detail = historyContent({ ...command, exitCode: 2 ** 31, durationMs: -1 })!
    expect(detail.exitCode).toBeUndefined()
    expect(detail.durationMs).toBeUndefined()
  })

  it('改动按文件分开，保留动作、改名两端和改动原文，标出缺项', () => {
    const detail = historyContent({
      type: 'fileChange',
      status: 'completed',
      changes: [
        { path: 'a', kind: { type: 'add' }, diff: 'PLUS_MARK' },
        { path: 'b', kind: { type: 'delete' }, diff: 'MINUS_MARK' },
        { path: 'c', kind: { type: 'update', move_path: 'd' }, diff: '@@\n-BEFORE\n+AFTER' },
        { path: 'e', kind: { type: 'update' }, diff: null },
      ],
    })!
    expect(content(detail, 'change')).toStrictEqual([
      'A a\nPLUS_MARK',
      'D b\nMINUS_MARK',
      'M c → d\n@@\n-BEFORE\n+AFTER',
      'M e',
      'missing',
    ])
    expect(detail.nativeCoverage).toBe('partial')
  })

  it('外部工具按参数、纯文字、结构化结果分别读取，忽略原生调试信息和资源', () => {
    const detail = historyContent({
      ...external,
      result: {
        _meta: { debug: 'PRIVATE_MARK' },
        content: [
          { type: 'text', text: 'RESULT_MARK', other: 'PRIVATE_MARK' },
          { type: 'image', data: 'PRIVATE_MARK' },
        ],
        structuredContent: { value: 'STRUCTURED_MARK' },
      },
      durationMs: 5,
    })!
    expect(JSON.parse(content(detail, 'arguments')[0]!)).toStrictEqual({
      server: 'test',
      tool: 'sample',
      arguments: { input: 'INPUT_MARK' },
    })
    expect(content(detail, 'result')).toStrictEqual([
      'RESULT_MARK',
      'not_supported',
      '{"value":"STRUCTURED_MARK"}',
    ])
    expect(JSON.stringify(detail)).not.toContain('PRIVATE_MARK')
    expect(detail.durationMs).toBe(5)
    expect(detail.nativeCoverage).toBe('partial')
  })

  it('外部工具的失败与空结果不混用，错误只读指定字段', () => {
    const failed = historyContent({
      ...external,
      status: 'failed',
      error: { message: 'ERROR_MARK', data: 'PRIVATE_MARK' },
      result: null,
    })!
    expect(content(failed, 'error')).toStrictEqual(['ERROR_MARK'])
    expect(content(failed, 'result')).toStrictEqual([])
    expect(JSON.stringify(failed)).not.toContain('PRIVATE_MARK')
    expect(
      content(historyContent({ ...external, result: { content: [] } })!, 'result'),
    ).toStrictEqual(['empty'])
    expect(content(historyContent({ ...external, result: null })!, 'result')).toStrictEqual([
      'missing',
    ])
  })

  it('危险控制字符和双向控制符可见，正常制表、换行和表情不变', () => {
    const detail = historyContent({
      ...command,
      aggregatedOutput: '\u001b[2J\u0000\r\u009b\u061c\u200e\u2028\u202e\u2066\ud801\n\t文🙂',
    })!
    expect(content(detail, 'output')).toStrictEqual([
      '\\u001b[2J\\u0000\\u000d\\u009b\\u061c\\u200e\\u2028\\u202e\\u2066\\ud801\n\t文🙂',
    ])
  })

  it('原生只保留部分和当前展示省略能同时标识，保留首尾', () => {
    const detail = historyContent({
      ...command,
      outputTruncated: true,
      aggregatedOutput: 'HEAD' + '字🙂'.repeat(40000) + 'TAIL',
    })!
    expect(detail.nativeCoverage).toBe('partial')
    expect(detail.truncated).toBe(true)
    const shown = content(detail, 'output')
    expect(shown[0]?.startsWith('HEAD')).toBe(true)
    expect(shown[1]).toBe('omitted')
    expect(shown[2]?.endsWith('TAIL')).toBe(true)
    expect(displayed(detail)).not.toContain('�')
  })

  it('超多结果的总块数有限制，不能标为原生截断', () => {
    const detail = historyContent({
      ...external,
      result: {
        content: Array.from({ length: 12000 }, (_, n) => ({ type: 'text', text: 'part' + n })),
      },
    })!
    expect(detail.blocks.length).toBeLessThanOrEqual(10000)
    expect(detail.truncated).toBe(true)
    expect(detail.nativeCoverage).toBe('unknown')
    expect(detail.blocks.at(-1)?.text).toBe('part11999')
    expect(content(detail, 'result')).toContain('omitted')
  })
})

function active(itemType: ToolItemType = 'commandExecution', callKey = 'call'): ToolActivity {
  return {
    type: 'activity',
    first: true,
    executionId: 'run',
    callKey,
    summary: { action: 'other', status: 'running', runtime: 'unknown', history: 'unknown' },
    ref: {
      driver: 'codex',
      format: 1,
      bindingVersion: 1,
      state: 'pending',
      scopeId: 'scope',
      threadId: 'thread',
      itemId: 'item',
      itemType,
    },
  }
}
const note = (fields: object) => ({ toolCallId: 'item', ...fields })
const delta = (data: string, terminal_id = 'item') =>
  note({ _meta: { terminal_output_delta: { data, terminal_id } } })
const input = note({ rawInput: { command: 'INPUT_MARK' } })

describe('运行片段仅存内存', () => {
  it('输入先到，追加增量、整段替换和刷新都不重复，已打开的副本保持原样', () => {
    const runtime = new RuntimeContent()
    const row = active()
    runtime.observe(row, input)
    const early = runtime.read('call')!
    expect(early.source).toBe('runtime')
    expect(content(early, 'command')).toStrictEqual(['INPUT_MARK'])
    expect(content(early, 'output')).toStrictEqual(['not_received'])
    runtime.observe(row, delta('FIRST'))
    runtime.observe(row, delta('SECOND'))
    expect(content(runtime.read('call')!, 'output')).toStrictEqual(['FIRSTSECOND'])
    runtime.observe(row, note({ rawOutput: { aggregatedOutput: 'FIRSTSECOND' } }))
    runtime.observe(row, delta('\nLAST'))
    const later = runtime.read('call')!
    expect(content(later, 'output')).toStrictEqual(['FIRSTSECOND\nLAST'])
    expect(content(early, 'output')).toStrictEqual(['not_received'])
    later.blocks.length = 0
    expect(content(runtime.read('call')!, 'command')).toStrictEqual(['INPUT_MARK'])
    runtime.clear('call')
    expect(runtime.read('call')).toBeUndefined()
  })

  it('终端编号、条目或阶段不符时，不借用相邻片段', () => {
    const runtime = new RuntimeContent()
    const row = active()
    runtime.observe(row, input)
    runtime.observe(row, delta('FOREIGN', 'another'))
    runtime.observe(row, { ...delta('OTHER', 'another'), toolCallId: 'another' })
    expect(content(runtime.read('call')!, 'output')).toStrictEqual(['not_received'])
    runtime.observe({ ...row, ref: { ...row.ref, scopeId: 'other' } }, delta('WRONG'))
    expect(runtime.read('call')).toBeUndefined()
    runtime.observe(row, input)
    runtime.observe({ ...row, ref: { ...row.ref, state: 'conflict' } }, delta('WRONG'))
    expect(runtime.read('call')).toBeUndefined()
  })

  it('读取文件只有位置时显示结构化输入，文件改动只展示指定位置和差异', () => {
    const runtime = new RuntimeContent()
    const locations = [{ path: 'src/a' }]
    runtime.observe(active(), note({ locations, title: 'PRIVATE_MARK' }))
    expect(content(runtime.read('call')!, 'arguments')[0]).toContain('src/a')
    runtime.observe(
      active('fileChange', 'edit'),
      note({
        locations,
        content: [
          {
            type: 'diff',
            path: 'src/a',
            oldText: 'OLD_MARK',
            newText: 'NEW_MARK',
            _meta: { kind: 'update', debug: 'PRIVATE_MARK' },
          },
        ],
      }),
    )
    const detail = runtime.read('edit')!
    const change = content(detail, 'change')[0]
    for (const mark of ['src/a', 'OLD_MARK', 'NEW_MARK']) expect(change).toContain(mark)
    expect(JSON.stringify(detail)).not.toContain('PRIVATE_MARK')
  })

  it('外部工具进度与命令分开，只保留已核实的参数和增量', () => {
    const runtime = new RuntimeContent()
    const row = active('mcpToolCall')
    runtime.observe(
      row,
      note({ rawInput: { ...external, debug: 'PRIVATE_MARK' }, _meta: { is_mcp_tool_call: true } }),
    )
    runtime.observe(
      row,
      note({
        _meta: {
          mcp_output_delta: { data: 'STEP' },
          terminal_output_delta: { data: 'PRIVATE_MARK', terminal_id: 'item' },
        },
      }),
    )
    const detail = runtime.read('call')!
    expect(content(detail, 'arguments')[0]).toContain('INPUT_MARK')
    expect(content(detail, 'output')).toStrictEqual(['STEP'])
    expect(JSON.stringify(detail)).not.toContain('PRIVATE_MARK')
  })

  it('按转义后字节保留输入和输出首尾，跨增量裁剪不拆字符，最近消息不会被长输入挤掉', () => {
    const runtime = new RuntimeContent()
    const row = active()
    runtime.observe(row, note({ rawInput: { command: 'INPUT' + '汉'.repeat(50000) + 'END' } }))
    runtime.observe(row, delta('FIRST' + '\u001b🙂'.repeat(30000)))
    runtime.observe(row, delta('尾'.repeat(40000) + 'LAST'))
    const detail = runtime.read('call')!
    expect(detail.truncated).toBe(true)
    expect(detail.nativeCoverage).not.toBe('complete')
    expect(bytes(detail)).toBeLessThanOrEqual(64 * 1024)
    expect(content(detail, 'command')[1]).toBe('omitted')
    expect(content(detail, 'output')[1]).toBe('omitted')
    for (const part of ['INPUT', 'END', 'FIRST', 'LAST']) expect(displayed(detail)).toContain(part)
    expect(displayed(detail)).not.toContain('�')
    expect(displayed(detail)).not.toContain('\u001b')
  })

  it('单机预算包含不同调用与空条目，删除可重复执行', () => {
    const runtime = new RuntimeContent()
    const large = delta('a'.repeat(65536))
    const keys = Array.from({ length: 300 }, (_, i) => 'call_' + i)
    for (const key of keys) runtime.observe(active('commandExecution', key), large)
    const all = keys.map((key) => runtime.read(key))
    expect(all[0]).toBeUndefined()
    expect(all.at(-1)).toBeDefined()
    expect(all.reduce((count, d) => count + (d ? bytes(d) : 0), 0)).toBeLessThanOrEqual(
      8 * 1024 * 1024,
    )
    for (let i = 0; i < 20000; i++)
      runtime.observe(active('commandExecution', 'empty_' + i), note({}))
    expect(runtime.read('empty_0')).toBeUndefined()
    runtime.clear('call_0')
    runtime.clear('call_0')
  })
})

it('已经裁剪的首段不混入下一条超长增量中的字符', () => {
  const runtime = new RuntimeContent()
  const row = active()
  runtime.observe(row, delta('首'.repeat(30000)))
  runtime.observe(row, delta('x'.repeat(150000)))
  const blocks = content(runtime.read('call')!, 'output')
  expect(blocks[0]).toMatch(/^首+$/u)
  expect(blocks[1]).toBe('omitted')
  expect(blocks[2]).toMatch(/^x+$/u)
})

it('早先片段因全机上限丢弃后，后续内容标出缺口', () => {
  const runtime = new RuntimeContent()
  const large = delta('x'.repeat(65536))
  for (let i = 0; i < 130; i++) runtime.observe(active('commandExecution', 'key_' + i), large)
  expect(runtime.read('key_0')).toBeUndefined()
  runtime.observe(active('commandExecution', 'key_0'), delta('LATER_MARK'), true)
  const detail = runtime.read('key_0')!
  expect(detail.truncated).toBe(true)
  expect(content(detail, 'output')).toStrictEqual(['omitted', 'LATER_MARK'])
})

it('位置提示不能替换先前的完整命令，终态与重放不能开启运行视图', () => {
  const runtime = new RuntimeContent()
  const row = active()
  runtime.observe(row, input)
  runtime.observe(row, note({ locations: [{ path: 'other' }] }))
  expect(content(runtime.read('call')!, 'command')).toStrictEqual(['INPUT_MARK'])
  runtime.observe({ ...row, summary: { ...row.summary, status: 'succeeded' } }, input)
  expect(runtime.read('call')).toBeUndefined()
  runtime.observe({ ...row, replayed: true }, input)
  expect(runtime.read('call')).toBeUndefined()
})

it('超长命令的预裁剪边界不拆分完整字符再转义', () => {
  const runtime = new RuntimeContent()
  const head = 'a'.repeat(16383)
  const tail = 'b'.repeat(16383)
  const value = head + '🦀' + 'x'.repeat(80000) + '🦀' + tail
  runtime.observe(active(), note({ rawInput: { command: value } }))
  const blocks = content(runtime.read('call')!, 'command')
  expect(blocks[0]?.slice(-2)).toBe('aa')
  expect(blocks[2]?.slice(0, 2)).toBe('bb')
  expect(blocks).toEqual([head, 'omitted', tail])
})

it('运行片段两端不能留下半个控制符转义', () => {
  const runtime = new RuntimeContent()
  const head = 'a'.repeat(16383)
  const tail = 'b'.repeat(16383)
  const value = head + '\u202e' + 'x'.repeat(100000) + '\u0000' + tail
  runtime.observe(active(), note({ rawInput: { command: value } }))
  const blocks = content(runtime.read('call')!, 'command')
  expect(blocks[0]?.slice(-2)).toBe('aa')
  expect(blocks[2]?.slice(0, 2)).toBe('bb')
  expect(blocks).toEqual([head, 'omitted', tail])
})
