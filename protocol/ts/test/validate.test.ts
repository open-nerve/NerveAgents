import { describe, expect, it } from 'vitest'
import { ERROR_CODES, PROTOCOL_VERSION } from '../src/index.js'
import {
  isDurableRecord,
  ProtocolError,
  parseCenterToEdge,
  parseEdgeToCenter,
} from '../src/validate.js'
import { enumOf, messages, protocolDir } from './schemas.js'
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
