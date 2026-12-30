import { describe, expect, it } from 'vitest'
import { ERROR_CODES, PROTOCOL_VERSION } from '../src/index.js'
import {
  isDurableRecord,
  ProtocolError,
  parseCenterToEdge,
  parseEdgeToCenter,
} from '../src/validate.js'
import { enumOf, example, messages, protocolDir } from './schemas.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function catchError(run: () => unknown): ProtocolError {
  try {
    run()
  } catch (error) {
    if (error instanceof ProtocolError) return error
    throw error
  }
  throw new Error('nothing was thrown')
}

it.each(messages('EdgeToCenter'))('parses %s', (_, text) => {
  expect(parseEdgeToCenter(text)).toEqual(JSON.parse(text))
})

it.each(messages('CenterToEdge'))('parses %s', (_, text) => {
  expect(parseCenterToEdge(text)).toEqual(JSON.parse(text))
})

it.each([
  ['not json', '{', 'invalid_json'],
  ['not an object', '[]', 'unknown_type'],
  ['null', 'null', 'unknown_type'],
  ['no type', '{}', 'unknown_type'],
  ['a type that is a built-in property name', '{"type":"constructor"}', 'unknown_type'],
  [
    'a type from the other direction',
    '{"type":"hello_ok","serverVersion":"0.1.0"}',
    'unknown_type',
  ],
  ['a missing field', '{"type":"hello","protocolVersion":1}', 'invalid_message'],
])('rejects %s', (_, raw, reason) => {
  expect(() => parseEdgeToCenter(raw)).toThrow(
    expect.objectContaining({ name: 'ProtocolError', reason }),
  )
})

// 重点检查 2
describe('a rejected message', () => {
  const record = { seq: 1, turnId: 't1', at: '2026-01-01T00:00:00.000Z' }
  const records = (fields: object) =>
    JSON.stringify({ type: 'records', sessionId: 's1', records: [{ ...record, ...fields }] })

  it('says where it is wrong without repeating its content', () => {
    const raw = records({
      nativeId: 'n1',
      at: 'secret-in-at',
      kind: 'agent_message',
      body: { text: 'secret-in-text' },
      'secret-key': 1,
    })
    const error = catchError(() => parseEdgeToCenter(raw))
    expect(error.at).toMatch(/^\/records\/0/)
    expect(String(error) + JSON.stringify(error)).not.toContain('secret')
  })

  it('does not carry the text of a JSON syntax error', () => {
    const error = catchError(() => parseEdgeToCenter('secret'))
    expect(String(error) + JSON.stringify(error)).not.toContain('secret')
    expect(error.cause).toBeUndefined()
  })
})

// 位置的用例和 Go 那边共用。规则的名字两个库叫法不同，只在这里核对
const KEYWORDS: Record<string, string> = {
  'a turn_end reason that is not listed': 'enum',
  'turn_end with an empty body': 'required',
  'notice with a null body': 'type',
  'approval_resolved with an extra body field': 'additionalProperties',
  'an answered approval without the option': 'required',
  'an expired approval with an option': 'false schema',
  'the second record of two': 'enum',
  'two wrong records': 'required',
  'the second diff of an approval record': 'type',
  'a record with an unknown kind': 'enum',
  'a record without a kind': 'enum',
  'a record that is a string': 'type',
  'a wrong outer field with good records': 'minLength',
  'a wrong outer field together with a wrong record': 'enum',
  'a live usage event with an extra field': 'additionalProperties',
  'a successful command result that carries an error': 'false schema',
  'an unknown command kind': 'enum',
  'a command without a kind': 'enum',
  'params of another command kind': 'required',
  'a command with wrong params': 'minLength',
  'identity cannot normalize to another session': 'nul',
  'unsafe byte length in summary': 'bytes',
  'repeated rejected sequence': 'order',
  'rejection beyond acknowledgement': 'order',
  'request for a different reference version': 'binding',
  'history request with unresolved scope': 'phase',
  'identity in a cancellation': 'nul',
  'raw control in a block': 'pattern',
}

interface PositionCase {
  name: string
  direction: 'EdgeToCenter' | 'CenterToEdge'
  message: unknown
  reason: string
  at: string
}

const positionCases = JSON.parse(
  readFileSync(join(protocolDir, 'error-positions.json'), 'utf8'),
) as PositionCase[]

it.each(positionCases)('locates the fault in $name', ({ name, direction, message, reason, at }) => {
  const parse = direction === 'EdgeToCenter' ? parseEdgeToCenter : parseCenterToEdge
  const error = catchError(() => parse(JSON.stringify(message)))
  expect(error).toMatchObject({ reason, at, message: `${reason} at ${at}: ${KEYWORDS[name]}` })
  expect(String(error) + JSON.stringify(error)).not.toContain('secret')
})

describe('constants', () => {
  it('match the definitions', () => {
    const file = readFileSync(join(protocolDir, 'PROTOCOL_VERSION'), 'utf8')
    expect(PROTOCOL_VERSION).toBe(2)
    expect(PROTOCOL_VERSION).toBe(Number(file))
    expect(ERROR_CODES).toEqual(enumOf('ErrorCode'))
  })
})

it('tells whether a value is a durable record', () => {
  const record = {
    seq: 1,
    turnId: 't1',
    at: '2026-12-28T00:00:00.000Z',
    kind: 'turn_end',
    body: { reason: 'completed' },
  }
  expect(isDurableRecord(record)).toBe(true)
  expect(isDurableRecord({ ...record, seq: 0 })).toBe(false)
  expect(isDurableRecord({ ...record, kind: 'agent_message' })).toBe(false)
  expect(isDurableRecord(null)).toBe(false)
})

describe('connection limits', () => {
  it('ignores deep handshake extensions and cleans only declared text', () => {
    const later = '['.repeat(4500) + '"\\u0000"' + ']'.repeat(4500)
    const raw = `{"type":"hello_rejected","message":"a\\u0000b","reason":"protocol_mismatch","later":${later},"seq":1.0}`
    expect(parseCenterToEdge(raw)).toMatchObject({ type: 'hello_rejected', message: 'ab' })
  })

  it('reports a protocol error for deeply nested malformed identity fields', () => {
    const bad = '['.repeat(4500) + '"\\u0000"' + ']'.repeat(4500)
    const raw = `{"type":"records","sessionId":${bad},"records":[]}`
    expect(catchError(() => parseEdgeToCenter(raw)).reason).toBe('invalid_message')
  })

  it('counts every list item, including nested ones, before schema validation', () => {
    const parse = (extra: unknown[]) =>
      parseEdgeToCenter(
        JSON.stringify({
          type: 'commands_state',
          running: ['one'],
          unseen: [...Array(9_999).fill('cmd'), ...extra],
          seen: [],
        }),
      )
    expect(() => parse([])).not.toThrow()
    expect(() => parse([null])).toThrow('invalid_message at /: items')
    const hello = (n: number) =>
      parseEdgeToCenter(
        JSON.stringify({
          type: 'hello',
          protocolVersion: 1,
          edgeVersion: '0.1.0',
          machineId: 'm',
          credential: 'c',
          later: { nested: [Array(n).fill(0)] },
        }),
      )
    expect(() => hello(9_999)).not.toThrow()
    expect(() => hello(10_000)).toThrow('invalid_message at /: items')
  })

  it('limits both directions by the bytes of the original UTF-8 frame', () => {
    for (const [parse, raw] of [
      [parseEdgeToCenter, '{"type":"session_info","sessionId":"s1","title":"中"}'],
      [parseCenterToEdge, '{"type":"session_gone","sessionId":"中"}'],
    ] as const) {
      const frame = raw + ' '.repeat(4 * 1024 * 1024 - Buffer.byteLength(raw))
      expect(() => parse(frame)).not.toThrow()
      expect(() => parse(frame + ' ')).toThrow('invalid_message at /: bytes')
    }
  })
})

describe('record validation', () => {
  const record = { seq: 1, turnId: 't1', at: '2026-01-01T00:00:00.000Z' }
  const frame = (item: object) =>
    JSON.stringify({ type: 'records', sessionId: 's1', records: [item] })
  const approval = (paths: string[]) => ({
    ...record,
    kind: 'approval_requested',
    body: { approvalId: 'a1', toolKind: 'edit', title: '', options: [], detail: { paths } },
  })

  it('checks the cleaned length of legacy text without changing a record from disk', () => {
    const item = { ...record, kind: 'agent_message', nativeId: 'm', body: { text: 'a\0b' } }
    expect(isDurableRecord(item)).toBe(true)
    expect(item.body.text).toBe('a\0b')
    expect(parseEdgeToCenter(frame(item))).toMatchObject({ records: [{ body: { text: 'ab' } }] })
    const empty = { ...item, body: { text: '\0' } }
    expect(isDurableRecord(empty)).toBe(false)
    expect(catchError(() => parseEdgeToCenter(frame(empty))).at).toBe('/records/0/body/text')
  })

  it('leaves replay and same-sequence conflicts after approval rejection to the receiver', () => {
    const item = { ...approval([]), eventId: 'event_1', callKey: 'k1' }
    const first = parseEdgeToCenter(frame(item))
    expect(parseCenterToEdge(example('RecordsAck/partial'))).toMatchObject({
      sessionId: 's1',
      rejected: [{ seq: 1, reason: 'approval_unavailable' }],
    })
    expect(parseEdgeToCenter(frame(item))).toEqual(first)
    const changed = { ...item, body: { ...item.body, title: 'changed' } }
    expect(parseEdgeToCenter(frame(changed))).toMatchObject({ records: [changed] })
  })

  it.each(['1.0', '1e3', '1E+0', '1.0000000000000001', '9007199254740992'])(
    'refuses a record sequence of %s without quoting it',
    (seq) => {
      const raw = frame(approval([])).replace('"seq":1', `"\\u0073eq": ${seq}`)
      const error = catchError(() => parseEdgeToCenter(raw))
      expect(error).toMatchObject({ reason: 'invalid_message', at: '/records/0/seq' })
      expect(error.message).not.toContain(seq)
    },
  )

  it('uses only the last occurrence of a sequence and leaves numbers in text alone', () => {
    const item = { ...record, kind: 'agent_message', nativeId: 'm', body: { text: '1.0,1e3}' } }
    const raw = frame(item).replace('"seq":1', '"seq":1.0,"seq":9007199254740991')
    expect(parseEdgeToCenter(raw)).toMatchObject({
      records: [{ ...item, seq: Number.MAX_SAFE_INTEGER }],
    })
  })

  it.each([
    ['fileCount', '1.0', '/body/summary/fileCount'],
    ['format', '1e0', '/body/ref/format'],
    ['bindingVersion', '1E+0', '/body/ref/bindingVersion'],
  ])('checks the integer spelling of %s inside tool bodies', (field, number, at) => {
    const body = {
      callKey: 'k1',
      summary: {
        action: 'read_file',
        status: 'running',
        runtime: 'unknown',
        history: 'unknown',
        fileCount: 1,
      },
      ref: { driver: 'codex', format: 1, bindingVersion: 1, scopeId: 's', state: 'pending' },
    }
    for (const kind of ['tool_call', 'tool_update']) {
      const raw = frame({ ...record, kind, eventId: 'event_1', body })
      const bad = raw.replace(`"${field}":1`, `"${field}":${number} `)
      expect(catchError(() => parseEdgeToCenter(bad))).toMatchObject({
        reason: 'invalid_message',
        at: '/records/0' + at,
      })
    }
  })

  it('checks individual records and batches, counting the batch list only on the wire', () => {
    const paths = Array<string>(10_000).fill('a')
    expect(isDurableRecord(approval(paths))).toBe(true)
    expect(isDurableRecord(approval([...paths, 'b']))).toBe(false)
    expect(() => parseEdgeToCenter(frame(approval(paths)))).toThrow('invalid_message at /: items')
    const text = '中'.repeat(1_400_000)
    expect(
      isDurableRecord({ ...record, kind: 'agent_message', nativeId: 'm', body: { text } }),
    ).toBe(false)
  })

  it('rejects embedded NUL in identifiers and paths without echoing unknown property names', () => {
    const item = approval(['file', 'a\0b'])
    expect(isDurableRecord(item)).toBe(false)
    expect(catchError(() => parseEdgeToCenter(frame(item))).at).toBe(
      '/records/0/body/detail/paths/1',
    )
    expect(isDurableRecord({ ...approval([]), turnId: 't\0x' })).toBe(false)
    const parse = (fields: object) =>
      parseEdgeToCenter(JSON.stringify({ type: 'session_info', ...fields }))
    expect(catchError(() => parse({ sessionId: 's\0x' })).at).toBe('/sessionId')
    const error = catchError(() => parse({ sessionId: 's', 'secret-key': { sessionId: 's\0x' } }))
    expect(String(error) + JSON.stringify(error)).not.toContain('secret')
    expect(catchError(() => parse({ type: 'session_\0info', sessionId: 's' })).reason).toBe(
      'unknown_type',
    )
    const result = {
      type: 'command_result',
      commandId: 'c',
      ok: true,
      result: { resolvedPath: 'a\0b' },
    }
    expect(catchError(() => parseEdgeToCenter(JSON.stringify(result))).at).toBe(
      '/result/resolvedPath',
    )
  })

  it.each(['tool_call', 'tool_update'])('checks the UTF-8 path budget for %s only', (kind) => {
    const path = '中'.repeat(170) + 'ab'
    const tool = (file: string) => ({
      ...record,
      kind,
      eventId: 'event_01',
      body: {
        callKey: 'call_01',
        summary: {
          action: 'read_file',
          status: 'running',
          runtime: 'unknown',
          history: 'unknown',
          path: file,
        },
      },
    })
    expect(isDurableRecord(approval(['/' + path]))).toBe(true)
    expect(isDurableRecord(tool(path))).toBe(true)
    expect(isDurableRecord(tool('src/🗂.ts'))).toBe(true)
    expect(() => parseEdgeToCenter(frame(tool(path)))).not.toThrow()
    for (const bad of [
      path + 'x',
      'a\0b',
      'a\u202eb',
      '../a',
      '/a',
      'a//b',
      'a\ud800',
      'a\ufffd',
    ]) {
      expect(isDurableRecord(tool(bad))).toBe(false)
      expect(catchError(() => parseEdgeToCenter(frame(tool(bad)))).at).toBe(
        '/records/0/body/summary/path',
      )
    }
  })
})

describe('prompt sequence', () => {
  const parse = (seq: string) =>
    parseCenterToEdge(
      example('PromptCommand/minimal').replace(/"lastSeq":\s*\d+/, `"lastSeq":${seq}`),
    )

  it.each(['-0', '1.0', '1e3', '9007199254740992'])('rejects a lastSeq of %s', (seq) => {
    expect(catchError(() => parse(seq))).toMatchObject({
      reason: 'invalid_message',
      at: '/params/lastSeq',
    })
  })

  it('accepts the two boundaries', () => {
    expect(parse('0')).toMatchObject({ params: { lastSeq: 0 } })
    expect(parse('9007199254740991')).toMatchObject({
      params: { lastSeq: Number.MAX_SAFE_INTEGER },
    })
  })
})

describe('records_ack', () => {
  const parse = (acked: string, ...seqs: string[]) => {
    const rejected = seqs.map((seq) => `{"seq":${seq},"reason":"invalid_record"}`).join(',')
    return parseCenterToEdge(
      `{"type":"records_ack","sessionId":"s1","ackedSeq":${acked}${rejected ? `,"rejected":[${rejected}]` : ''}}`,
    )
  }
  it('accepts an ordered list up to and including the boundary', () => {
    expect(() => parse('3')).not.toThrow()
    expect(() => parse('3', '1', '3')).not.toThrow()
  })

  it.each(['0', '1.0', '1e3', '9007199254740992'])('refuses an invalid ackedSeq of %s', (acked) => {
    expect(catchError(() => parse(acked)).at).toBe('/ackedSeq')
  })

  it.each([
    ['0', undefined, 0],
    ['2.0', undefined, 0],
    ['1', '4', 1],
    ['2', '1', 1],
    ['2', '2', 1],
  ] as const)('checks the sequence numbers %s and %s', (first, second, index) => {
    const seqs = second ? [first, second] : [first]
    expect(catchError(() => parse('3', ...seqs)).at).toBe(`/rejected/${index}/seq`)
  })
})

it('keeps the upload batch within the acknowledgement budget', () => {
  const record = {
    turnId: 't',
    at: '2026-01-01T00:00:00.000Z',
    kind: 'tool_tracking',
    body: { mode: 'enabled' },
  }
  const batch = (length: number) =>
    JSON.stringify({
      type: 'records',
      sessionId: 's',
      records: Array.from({ length }, (_, i) => ({ ...record, seq: i + 1, eventId: 'e' + i })),
    })
  expect(() => parseEdgeToCenter(batch(500))).not.toThrow()
  expect(catchError(() => parseEdgeToCenter(batch(501))).at).toBe('/records')
})

it('仅接收本批第一条紧邻的已确认水位', () => {
  const frame =
    '{"type":"records","sessionId":"s","records":[{"seq":7,"turnId":"t","at":"2026-01-01T00:00:00.000Z","kind":"notice","body":{"code":"storage_error","message":"retry"}}],"confirmedSeq":'
  expect(parseEdgeToCenter(frame + '6}')).toMatchObject({ confirmedSeq: 6 })
  for (const bad of ['0', '5', '6.0', '6e0', '7', '9007199254740992']) {
    expect(catchError(() => parseEdgeToCenter(frame + bad + '}')).at).toBe('/confirmedSeq')
  }
})
