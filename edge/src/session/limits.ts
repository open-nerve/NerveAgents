// 记录里的内容有多大、怎么截短。大小都是编码成 JSON 之后的 UTF-8 字节数
/// <reference lib="es2024.string" />
import type { ApprovalRequestedBody } from '@nerveagents/protocol'

const MAX_BODY_BYTES = 1024 * 1024
/** 一段文字的上限。它编码后两头的引号也算在 1 MiB 里 */
export const MAX_TEXT_BYTES = MAX_BODY_BYTES - 2
/** 审批里的目录、工具种类、选项文字的上限，同样算上引号 */
const MAX_LABEL_BYTES = 4096 - 2
const MAX_FILES = 1000

/** 中心的数据库存不了 U+0000 */
export const dropNul = (text: string) => text.replaceAll('\0', '')

/** 也存不了落单的半个字符，换成 U+FFFD。只能用在完整的文字上：半个字符可能在等下一段 */
export const clean = (text: string) => dropNul(text).toWellFormed()

/** 由两个代码单元组成的字符，前一半和后一半 */
export const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff
const SHORT_ESCAPES = new Set([...'\b\t\n\f\r'].map((char) => char.charCodeAt(0)))

/**
 * 从头开始，编码后不超过 `room` 个字节的最长一截：多少个代码单元、多少字节（不算引号）。
 * 不会停在一个字符的两个代码单元中间。只扫一遍，大段文字也不慢
 */
export function fit(text: string, room: number): { length: number; bytes: number } {
  let length = 0
  let bytes = 0
  while (length < text.length) {
    const code = text.charCodeAt(length)
    let units = 1
    let cost = 3
    if (code === 0x22 || code === 0x5c) cost = 2
    else if (code < 0x20) cost = SHORT_ESCAPES.has(code) ? 2 : 6
    else if (code < 0x80) cost = 1
    else if (code < 0x800) cost = 2
    else if (isHigh(code) && isLow(text.charCodeAt(length + 1))) [units, cost] = [2, 4]
    // 落单的一半写成 \udXXX
    else if (isHigh(code) || isLow(code)) cost = 6
    if (bytes + cost > room) break
    length += units
    bytes += cost
  }
  return { length, bytes }
}

export const limitText = (text: string, room = MAX_TEXT_BYTES) =>
  text.slice(0, fit(text, room).length)

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

/** 截掉末尾，让编码后至少少 `excess` 个字节；不够少就截空 */
const shorten = (text: string, excess: number) =>
  excess <= 0 ? text : text.slice(0, fit(text, sizeOf(text) - 2 - excess).length)

function cleanApproval(body: ApprovalRequestedBody): ApprovalRequestedBody {
  const { command, cwd, diffs, ...rest } = body.detail
  let cut = false
  const label = (text: string) => {
    const whole = clean(text)
    const kept = limitText(whole, MAX_LABEL_BYTES)
    cut ||= kept !== whole
    return kept
  }
  const toolKind = label(body.toolKind)
  const dir = cwd && label(cwd)
  const options = body.options
    // 编号要原样还给 agent，不能改也不能截。中心存不了的编号选了也没用，不给人看
    .filter(({ optionId }) => optionId === clean(optionId))
    .map((option) => ({ ...option, label: label(option.label) }))
  return {
    approvalId: body.approvalId,
    toolKind,
    title: clean(body.title),
    detail: {
      ...rest,
      ...(command !== undefined && { command: clean(command) }),
      ...(dir && { cwd: dir }),
      ...(diffs && {
        diffs: diffs.map(({ path, oldText, newText }) => ({
          path: clean(path),
          oldText: oldText === null ? null : clean(oldText),
          newText: clean(newText),
        })),
      }),
      ...(cut ? { truncated: true as const } : {}),
    },
    options,
  }
}

/** 去掉存不了的字符，太大时先从后往前去掉文件，还大就截命令，最后截标题 */
export function limitApproval(input: ApprovalRequestedBody): ApprovalRequestedBody {
  const whole = cleanApproval(input)
  const { diffs = [], ...detail } = whole.detail
  if (diffs.length <= MAX_FILES && sizeOf(whole) <= MAX_BODY_BYTES) return whole

  const body = { ...whole, detail: { ...detail, truncated: true as const } }
  const withFiles = (files: typeof diffs) => ({
    ...body,
    detail: { ...body.detail, diffs: files },
  })
  let room = MAX_BODY_BYTES - sizeOf(withFiles([]))
  let kept = 0
  for (const file of diffs.slice(0, MAX_FILES)) {
    room -= sizeOf(file) + (kept > 0 ? 1 : 0)
    if (room < 0) break
    kept++
  }
  if (kept > 0) return withFiles(diffs.slice(0, kept))

  const excess = () => sizeOf(body) - MAX_BODY_BYTES
  if (body.detail.command) body.detail.command = shorten(body.detail.command, excess())
  body.title = shorten(body.title, excess())
  return body
}
