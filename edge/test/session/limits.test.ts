import type { ApprovalRequestedBody } from '@nerveagents/protocol'
import { describe, expect, it } from 'vitest'
import { clean, fit, limitApproval, limitText } from '../../src/session/limits.js'

const MIB = 1024 * 1024
const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

describe('fit', () => {
  it.each([
    ['ascii', 'plain text'],
    ['quotes and backslashes', 'say "hi" \\ bye'],
    ['short escapes', '\b\t\n\f\r'],
    ['control characters', '\u0001\u001f\u000b\u007f'],
    ['two, three and four bytes', 'é߿ࠀ中\u2028\uffff😀'],
    ['halves of a pair', '\ud83d x \ude00 \ude00\ud83d'],
  ])('counts like JSON: %s', (_, text) => {
    const bytes = sizeOf(text) - 2
    expect(fit(text, 1000)).toEqual({ length: text.length, bytes })
    expect(fit(text, bytes)).toEqual({ length: text.length, bytes })
    expect(fit(text, bytes - 1).length).toBeLessThan(text.length)
  })

  it('does not cut a pair in two', () => {
    expect(fit('ab😀', 5)).toEqual({ length: 2, bytes: 2 })
    expect(fit('ab😀', 6)).toEqual({ length: 4, bytes: 6 })
  })
})

describe('limitText', () => {
  it('keeps a text of exactly 1 MiB and cuts one more byte', () => {
    const text = 'x'.repeat(MIB - 2)
    expect(sizeOf(text)).toBe(MIB)
    expect(limitText(text)).toBe(text)
    expect(limitText(`${text}y`)).toBe(text)
  })
})

describe('clean', () => {
  it('drops U+0000', () => {
    expect(clean('\0a\0\u0001b\0')).toBe('a\u0001b')
  })

  it('replaces halves of a pair', () => {
    expect(clean('\ud83d x \ude00 😀 \ud83d')).toBe('\ufffd x \ufffd 😀 \ufffd')
    expect(clean('\ud83d\0\ude00')).toBe('😀')
  })
})

type Detail = ApprovalRequestedBody['detail']
const approval = (detail: Detail, title = 'Edit'): ApprovalRequestedBody => ({
  approvalId: 'a1',
  toolKind: 'edit',
  title,
  detail,
  options: [{ optionId: 'yes', kind: 'allow_once', label: 'Yes' }],
})
const files = (count: number, newText = 'new') =>
  Array.from({ length: count }, (_, i) => ({ path: `f${i}`, oldText: null, newText }))
/** 把 `make` 造出来的审批补到正好 `size` 个字节 */
const padded = (size: number, make: (padding: string) => ApprovalRequestedBody) =>
  make('x'.repeat(size - sizeOf(make(''))))

describe('limitApproval', () => {
  it('leaves an approval within the limits alone', () => {
    const body = approval({ command: 'ls', cwd: '/work', diffs: files(1000) })
    expect(limitApproval(body)).toEqual(body)
  })

  it('keeps the first 1,000 files', () => {
    const limited = limitApproval(approval({ diffs: files(1001) }))
    expect(limited.detail).toEqual({ diffs: files(1000), truncated: true })
  })

  it('keeps exactly 1 MiB', () => {
    const body = padded(MIB, (padding) => approval({ diffs: [...files(3), ...files(1, padding)] }))
    expect(sizeOf(body)).toBe(MIB)
    expect(limitApproval(body)).toEqual(body)
  })

  it('drops files from the end when it is one byte over', () => {
    const body = padded(MIB + 1, (padding) =>
      approval({ command: 'patch', diffs: [...files(3), ...files(1, padding)] }),
    )
    const limited = limitApproval(body)
    expect(limited).toEqual(approval({ command: 'patch', diffs: files(3), truncated: true }))
  })

  it('keeps as many files as fit, and no smaller one after a gap', () => {
    const third = 'x'.repeat(MIB / 3)
    const body = approval({ diffs: [...files(4, third), { path: 'z', oldText: '', newText: '' }] })
    const limited = limitApproval(body)
    expect(limited.detail.diffs).toEqual(files(2, third))
    expect(sizeOf(limited)).toBeLessThanOrEqual(MIB)
  })

  it('fills the room to the last byte', () => {
    // 去掉第二个文件之后，标记和第一个文件正好占满
    const first = padded(MIB, (padding) => approval({ diffs: files(1, padding), truncated: true }))
    const [kept] = first.detail.diffs!
    const body = approval({ diffs: [kept!, ...files(1)] })
    expect(limitApproval(body)).toEqual(first)
    const over = approval({ diffs: [{ ...kept!, newText: `${kept!.newText}y` }, ...files(1)] })
    expect(limitApproval(over).detail).toEqual({ truncated: true })
  })

  it('cuts the command after the files, then the title', () => {
    const big = 'x'.repeat(MIB)
    const command = limitApproval(approval({ command: big, cwd: '/work', diffs: files(2) }))
    expect(command.detail).toEqual({
      command: expect.stringMatching(/^x+$/) as string,
      cwd: '/work',
      truncated: true,
    })
    expect(command.title).toBe('Edit')
    expect(sizeOf(command)).toBe(MIB)

    const title = limitApproval(approval({ command: big }, big))
    expect(title.detail).toEqual({ command: '', truncated: true })
    expect(sizeOf(title)).toBe(MIB)
  })

  it('does not cut a pair in two', () => {
    for (const lead of ['', 'x', 'xx', 'xxx']) {
      const { command } = limitApproval(approval({ command: lead + '😀'.repeat(MIB / 4) })).detail
      expect(command).not.toMatch(/\p{Surrogate}/u)
      expect(command!.startsWith(`${lead}😀`)).toBe(true)
    }
  })

  it('drops U+0000 before it counts, and a directory that is empty', () => {
    const body = approval({
      command: '\0'.repeat(MIB) + 'ls',
      cwd: '\0',
      diffs: [{ path: 'a\0', oldText: 'x\0', newText: '\0y' }],
    })
    const noisy = { ...body, title: 'T\0', toolKind: 'edit\0' }
    noisy.options = [{ optionId: 'yes', kind: 'allow_once', label: 'Yes\0' }]
    expect(limitApproval(noisy)).toEqual({
      ...approval({ command: 'ls', diffs: [{ path: 'a', oldText: 'x', newText: 'y' }] }, 'T'),
    })
  })

  it('cuts the directory, the kind and the labels to 4 KiB each', () => {
    const fits = 'x'.repeat(4096 - 2)
    const option = (label: string) => ({ optionId: 'yes', kind: 'allow_once' as const, label })
    const make = (text: string, detail: Detail = { cwd: text }): ApprovalRequestedBody => ({
      ...{ approvalId: 'a1', toolKind: text, title: 'Edit', detail },
      options: [option(text), option('No')],
    })
    expect(limitApproval(make(fits))).toEqual(make(fits))
    const cut = make(fits, { cwd: fits, truncated: true })
    expect(limitApproval(make(`${fits}y`))).toEqual(cut)
    // 只有选项文字太长也要标出来
    const label = { ...approval({}), options: [option(`${fits}y`)] }
    expect(limitApproval(label)).toEqual({
      ...approval({ truncated: true }),
      options: [option(fits)],
    })
    expect(limitApproval(make('😀'.repeat(2000))).toolKind).toBe('😀'.repeat(1023))
  })

  it('never changes the id of an option', () => {
    const optionId = 'x'.repeat(10_000)
    const long = {
      ...approval({}),
      options: [{ optionId, kind: 'allow_once' as const, label: '' }],
    }
    expect(limitApproval(long)).toEqual(long)
    // 传不过去的编号，选了也没用：agent 要的是原样
    const options = ['a\0', 'b\ud83d', 'c'].map((id) => ({ ...long.options[0]!, optionId: id }))
    expect(limitApproval({ ...long, options }).options).toEqual([options[2]])
  })

  it('replaces halves of a pair', () => {
    const half = '\ud83d'
    const body = approval(
      { command: half, cwd: half, diffs: [{ path: half, oldText: half, newText: half }] },
      half,
    )
    expect(JSON.stringify(limitApproval(body))).not.toMatch(/\\ud83d/)
  })
})
