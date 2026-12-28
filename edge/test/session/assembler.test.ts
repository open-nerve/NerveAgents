import { describe, expect, it } from 'vitest'
import { Assembler } from '../../src/session/assembler.js'

const MIB = 1024 * 1024
/** 编码之后正好 1 MiB 的文字，引号也算 */
const FULL = 'x'.repeat(MIB - 2)

/** 把一条消息分成几段放进去，返回实时内容和最后的整段 */
function assemble(...parts: string[]) {
  const assembler = new Assembler()
  const live = parts.flatMap((part) => assembler.add('m1', part) ?? [])
  return { live, message: assembler.finish('m1') }
}

const liveText = (live: { offset: number; text: string }[]) =>
  live.reduce((text, piece) => {
    expect(piece.offset).toBe(text.length)
    return text + piece.text
  }, '')

describe('putting the pieces together', () => {
  it('gives every piece its offset and the whole text at the end', () => {
    const { live, message } = assemble('Hello', ', ', 'wörld 😀', '!')
    expect(live[0]).toEqual({ kind: 'message_delta', messageId: 'm1', offset: 0, text: 'Hello' })
    expect(live.map((piece) => piece.offset)).toEqual([0, 5, 7, 15])
    expect(message).toEqual({ messageId: 'm1', text: 'Hello, wörld 😀!' })
  })

  it('leaves out U+0000 everywhere', () => {
    const { live, message } = assemble('a\0b', '\0', 'c\0')
    expect(message).toEqual({ messageId: 'm1', text: 'abc' })
    expect(live.map(({ offset, text }) => [offset, text])).toEqual([
      [0, 'ab'],
      [2, 'c'],
    ])
  })

  it('gives nothing for an empty message', () => {
    expect(assemble('', '\0')).toEqual({ live: [], message: undefined })
    expect(new Assembler().finish('unknown')).toBeUndefined()
  })

  it('waits for the other half of a pair', () => {
    const { live, message } = assemble('a\ud83d', '\ude00b')
    expect(live.map(({ offset, text }) => [offset, text])).toEqual([
      [0, 'a'],
      [1, '😀b'],
    ])
    expect(message!.text).toBe('a😀b')
    // 后一半始终没来，就不要了
    expect(assemble('a\ud83d').message!.text).toBe('a')
  })

  it('replaces halves without the other one, live too', () => {
    const { live, message } = assemble('a\ude00', 'b\ud83d', 'c', '\ud83d', '\ude00')
    expect(message!.text).toBe('a\ufffdb\ufffdc😀')
    expect(liveText(live)).toBe(message!.text)
  })

  it('tells the unfinished text, and what is left at the end', () => {
    const assembler = new Assembler()
    assembler.add('m1', 'one ')
    assembler.add('m1', 'two')
    assembler.add('m2', 'other')
    expect(assembler.unfinished()).toEqual([
      { kind: 'message_delta', messageId: 'm1', offset: 0, text: 'one two' },
      { kind: 'message_delta', messageId: 'm2', offset: 0, text: 'other' },
    ])
    assembler.finish('m1')
    expect(assembler.finishAll()).toEqual([{ messageId: 'm2', text: 'other' }])
    expect(assembler.unfinished()).toEqual([])
    expect(assembler.finishAll()).toEqual([])
  })
})

describe('the limit of 1 MiB', () => {
  it('keeps exactly 1 MiB', () => {
    const { live, message } = assemble(FULL)
    expect(message).toEqual({ messageId: 'm1', text: FULL })
    expect(liveText(live)).toBe(FULL)
  })

  it.each([
    ['in one piece', [`${FULL}y`]],
    ['in two pieces', [FULL, 'y']],
  ])('cuts one byte more, %s, live too', (_, parts) => {
    const { live, message } = assemble(...parts)
    expect(message).toEqual({ messageId: 'm1', text: FULL, truncated: true })
    expect(liveText(live)).toBe(FULL)
  })

  it('does not cut a pair in two', () => {
    const text = FULL.slice(3)
    expect(assemble(`${text}😀`, 'z').message).toEqual({ messageId: 'm1', text, truncated: true })
    expect(assemble(`${text.slice(1)}😀`).message).toEqual({
      messageId: 'm1',
      text: `${text.slice(1)}😀`,
    })
    // 两半分两段来的时候也一样
    expect(assemble(`${text}\ud83d`, '\ude00z').message!.text).toBe(text)
  })

  it('counts control characters as six bytes', () => {
    const fits = Math.floor((MIB - 2) / 6)
    expect(assemble('\u0001'.repeat(fits)).message).not.toHaveProperty('truncated')
    const { message } = assemble('\u0001'.repeat(fits + 1))
    expect(message).toEqual({ messageId: 'm1', text: '\u0001'.repeat(fits), truncated: true })
  })

  it('adds nothing after the cut, even if it would fit', () => {
    const text = FULL.slice(3)
    expect(assemble(text, '😀', 'z').message).toEqual({ messageId: 'm1', text, truncated: true })
  })

  it('takes 5 MB in small pieces', () => {
    const { live, message } = assemble(
      ...Array<string>(100_000).fill('中文 and more, 50 bytes of text for each of them'),
    )
    expect(Buffer.byteLength(JSON.stringify(message!.text))).toBeGreaterThan(MIB - 4)
    expect(liveText(live)).toBe(message!.text)
  })
})
