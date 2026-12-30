import { expect, it } from 'vitest'
import { isDurableRecord, parseCenterToEdge, parseEdgeToCenter } from '../src/validate.js'
import { example, validatorFor } from './schemas.js'

const read = JSON.parse(example('ToolDetailRead/minimal'))
const result = JSON.parse(example('ToolDetailResult/history'))
const cancel = JSON.parse(example('ToolDetailCancel/minimal'))

it('never treats queries, cancellations or results as durable instructions or events', () => {
  for (const value of [read, cancel, result]) {
    expect(isDurableRecord(value)).toBe(false)
    for (const name of ['Command', 'LiveEvent', 'CenterToWeb', 'CenterToWebV2'])
      expect(validatorFor(name)(value)).toBe(false)
  }
})

it('checks the binding and the available phase before reading', () => {
  const runtime = { ...read, phase: 'runtime', ref: JSON.parse(example('ToolRef/minimal')) }
  expect(parseCenterToEdge(JSON.stringify(runtime))).toEqual(runtime)
  for (const changed of [
    { ...read, bindingVersion: 2 },
    { ...runtime, phase: 'history' },
    { ...runtime, ref: { ...runtime.ref, state: 'conflict' } },
    { ...runtime, ref: { ...runtime.ref, state: 'unavailable' } },
    { ...read, callKey: 'k\0x' },
  ])
    expect(() => parseCenterToEdge(JSON.stringify(changed))).toThrow('invalid_message')
})

it('counts the entire encoded detail including escapes and UTF-8', () => {
  const block = { kind: 'output', state: 'present', text: '中\n\\⚙"' }
  const frame = () => JSON.stringify({ ...result, detail: { ...result.detail, blocks: [block] } })
  block.text += 'x'.repeat(256 * 1024 - Buffer.byteLength(frame()))
  expect(parseEdgeToCenter(frame())).toEqual(JSON.parse(frame()))
  block.text += '"'
  expect(() => parseEdgeToCenter(frame())).toThrow('invalid_message at /: bytes')
  block.text = 'x\0y'
  expect(() => parseEdgeToCenter(frame())).toThrow('invalid_message')
  block.text = 'x\\u0000y'
  expect(parseEdgeToCenter(frame())).toEqual(JSON.parse(frame()))
})

it('reports a missing middle independently of upstream truncation', () => {
  const head = { kind: 'output', state: 'present', text: 'first' }
  const tail = { ...head, text: 'last' }
  const more = {
    ...result,
    detail: {
      ...result.detail,
      nativeCoverage: 'partial',
      truncated: true,
      blocks: [head, { kind: 'output', state: 'omitted' }, tail],
    },
  }
  expect(parseEdgeToCenter(JSON.stringify(more))).toEqual(more)
})

it('counts all lists even when the encoded size is small', () => {
  const frame = (n: number) =>
    JSON.stringify({ ...result, detail: { ...result.detail, blocks: Array(n).fill(0) } })
  expect(() => parseEdgeToCenter(frame(10001))).toThrow('invalid_message at /: items')
})

it('requires canonical integer fields on all three message types', () => {
  for (const [value, fields, parse] of [
    [read, ['format', 'remainingMs', 'bindingVersion'], parseCenterToEdge],
    [cancel, ['bindingVersion'], parseCenterToEdge],
    [result, ['exitCode', 'durationMs', 'bindingVersion'], parseEdgeToCenter],
  ] as const)
    for (const name of fields) {
      const raw = JSON.stringify(value).replace(new RegExp('"' + name + '":\\d+', 'g'), '$&.0')
      expect(() => parse(raw)).toThrow('invalid_message')
    }
})
