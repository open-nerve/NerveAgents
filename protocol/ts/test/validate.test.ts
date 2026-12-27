import { describe, expect, it } from 'vitest'
import { ERROR_CODES, PROTOCOL_VERSION } from '../src/index.js'
import { ProtocolError, parseCenterToEdge, parseEdgeToCenter } from '../src/validate.js'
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

  it('points into the member of a nested union that the message is closest to', () => {
    const raw = records({ kind: 'turn_end', body: { reason: 'secret-reason' } })
    expect(catchError(() => parseEdgeToCenter(raw))).toMatchObject({
      at: '/records/0/body/reason',
      message: 'invalid_message at /records/0/body/reason: enum',
    })
  })

  const good = { ...record, kind: 'agent_message', body: { text: 'secret-text' } }
  const list = (...items: unknown[]) =>
    JSON.stringify({ type: 'records', sessionId: 's1', records: items })
  const live = (event: object) =>
    JSON.stringify({ type: 'live', sessionId: 's1', turnId: 't1', event })

  // 里层联合类型的成员由 `kind` 指定，位置不能落到没有错的字段上
  it.each([
    [
      'turn_end with an empty body',
      records({ kind: 'turn_end', body: {} }),
      '/records/0/body',
      'required',
    ],
    ['notice with a null body', records({ kind: 'notice', body: null }), '/records/0/body', 'type'],
    [
      'approval_resolved with an extra body field',
      records({
        kind: 'approval_resolved',
        body: { approvalId: 'secret-id', outcome: 'expired', 'secret-key': 1 },
      }),
      '/records/0/body',
      'additionalProperties',
    ],
    [
      'the second record of two',
      list(good, { ...record, seq: 2, kind: 'turn_end', body: { reason: 'secret-reason' } }),
      '/records/1/body/reason',
      'enum',
    ],
    [
      'a live usage event with an extra field',
      live({ kind: 'usage', used: 1, size: 2, 'secret-key': 1 }),
      '/event',
      'additionalProperties',
    ],
    [
      'a record with an unknown kind',
      records({ kind: 'secret-kind', body: {} }),
      '/records/0/kind',
      'enum',
    ],
    ['a record without a kind', records({ body: { text: 'secret' } }), '/records/0/kind', 'enum'],
    ['a record that is a string', list('secret-record'), '/records/0', 'type'],
  ])('is located in %s', (_, raw, at, keyword) => {
    const error = catchError(() => parseEdgeToCenter(raw))
    expect(error).toMatchObject({
      reason: 'invalid_message',
      at,
      message: `invalid_message at ${at}: ${keyword}`,
    })
    expect(String(error) + JSON.stringify(error)).not.toContain('secret')
  })

  it.each([
    ['an unknown command kind', '{"type":"command","commandId":"c1","kind":"secret"}', '/kind'],
    ['a command without a kind', '{"type":"command","commandId":"c1"}', '/kind'],
    ['params of another command kind', paramsOfAnotherKind(), '/params'],
  ])('is %s', (_, raw, at) => {
    expect(catchError(() => parseCenterToEdge(raw))).toMatchObject({
      reason: 'invalid_message',
      at,
    })
  })
})

function paramsOfAnotherKind() {
  const prompt = JSON.parse(example('PromptCommand/minimal')) as object
  return JSON.stringify({ ...prompt, kind: 'check_dir', params: {} })
}

describe('constants', () => {
  it('match the definitions', () => {
    const file = readFileSync(join(protocolDir, 'PROTOCOL_VERSION'), 'utf8')
    expect(PROTOCOL_VERSION).toBe(Number(file))
    expect(ERROR_CODES).toEqual(enumOf('ErrorCode'))
  })
})
