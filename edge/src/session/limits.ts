// 记录里的内容有多大、怎么截短。大小都是编码成 JSON 之后的 UTF-8 字节数
/// <reference lib="es2024.string" />
import type { ApprovalDetail, ApprovalRequestedBody } from '@nerveagents/protocol'

const MAX_BODY_BYTES = 1024 * 1024
/** 一段文字的上限。它编码后两头的引号也算在 1 MiB 里 */
export const MAX_TEXT_BYTES = MAX_BODY_BYTES - 2
/** 审批里的目录、工具种类、选项文字的上限，同样算上引号 */
const MAX_LABEL_BYTES = 4096 - 2
const MAX_FILES = 1000
/** 审批里的 `paths` 和 `notes` 各最多这么多条：中心收的一条消息，里面的列表加起来有上限 */
const MAX_ITEMS = 1000
/** 审批里的 `otherInput`、`notes` 合计、`paths` 合计的上限，算上引号和括号 */
const MAX_EXTRA_BYTES = 64 * 1024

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

/** 太多、太大时从末尾去掉，没有超过就原样返回。`part` 决定碰到的那一条能不能只留一截 */
function limitList(list: string[], part: (text: string, excess: number) => string): string[] {
  if (list.length <= MAX_ITEMS && sizeOf(list) <= MAX_EXTRA_BYTES) return list
  const kept = list.slice(0, MAX_ITEMS)
  let excess = sizeOf(kept) - MAX_EXTRA_BYTES
  while (excess > 0) {
    const last = kept.pop()!
    const rest = part(last, excess)
    if (rest !== '') return [...kept, rest]
    excess -= sizeOf(last) + 1
  }
  return kept
}

const limitNotes = (notes: string[]) => limitList(notes, shorten)
/** 半截的路径是另一个地方，只能整条去掉 */
const limitPaths = (paths: string[]) => limitList(paths, () => '')

const cleanAll = (texts: string[]) => texts.map(clean).filter((text) => text !== '')

/** 0 到 `count` 里放得下的最大的数。放得下一个数，就放得下更小的 */
function most(count: number, fits: (n: number) => boolean): number {
  let low = 0
  while (low < count) {
    const middle = Math.ceil((low + count) / 2)
    if (fits(middle)) low = middle
    else count = middle - 1
  }
  return low
}

/** 没有内容的字段不带 */
function compact({ diffs, paths, notes, otherInput, ...rest }: ApprovalDetail): ApprovalDetail {
  return {
    ...rest,
    ...(diffs?.length && { diffs }),
    ...(paths?.length && { paths }),
    ...(notes?.length && { notes }),
    ...(otherInput && { otherInput }),
  }
}

/** 去掉存不了的字符，各项截到自己的上限。命令、改动和标题只有合起来的上限，由 `limitApproval` 截 */
function cleanApproval(body: ApprovalRequestedBody): ApprovalRequestedBody {
  const { command, cwd, diffs, paths = [], notes = [], otherInput = '', ...rest } = body.detail
  let cut = false
  const limited = <T>(whole: T, limit: (whole: T) => T): T => {
    const kept = limit(whole)
    cut ||= kept !== whole
    return kept
  }
  const label = (text: string) => limited(clean(text), (whole) => limitText(whole, MAX_LABEL_BYTES))
  const toolKind = label(body.toolKind)
  const dir = cwd && label(cwd)
  const options = body.options
    // 编号要原样还给 agent，不能改也不能截。中心存不了的编号选了也没用，不给人看
    .filter(({ optionId }) => optionId === clean(optionId))
    .map((option) => ({ ...option, label: label(option.label) }))
  const extras = {
    paths: limited([...new Set(cleanAll(paths))], limitPaths),
    notes: limited(cleanAll(notes), limitNotes),
    otherInput: limited(clean(otherInput), (whole) => limitText(whole, MAX_EXTRA_BYTES - 2)),
  }
  return {
    approvalId: body.approvalId,
    toolKind,
    title: clean(body.title),
    detail: compact({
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
      ...extras,
      ...(cut ? { truncated: true as const } : {}),
    }),
    options,
  }
}

/**
 * 审批截到放得下为止：先从后往前去掉文件，它们的路径补进 `paths`；再截命令；最后截标题。
 * 附带的 `paths`、`notes` 和 `otherInput` 只有自己的上限，不因为命令长而变少：
 * 不然一条很长的命令就能把跟着它的权限挤掉，用户看不到
 */
export function limitApproval(input: ApprovalRequestedBody): ApprovalRequestedBody {
  const whole = cleanApproval(input)
  const { diffs = [], paths = [] } = whole.detail
  const excessOf = (body: ApprovalRequestedBody) => sizeOf(body) - MAX_BODY_BYTES
  if (diffs.length <= MAX_FILES && excessOf(whole) <= 0) return whole

  const withFiles = (kept: number) => {
    const dropped = diffs.slice(kept).map(({ path }) => path)
    const detail = compact({
      ...whole.detail,
      diffs: diffs.slice(0, kept),
      paths: limitPaths([...new Set([...paths, ...dropped])]),
      truncated: true,
    })
    return { ...whole, detail }
  }
  // 路径只是文件的一部分，所以少留一个文件一定更短
  const body = withFiles(
    most(Math.min(diffs.length, MAX_FILES), (kept) => excessOf(withFiles(kept)) <= 0),
  )
  const { command } = body.detail
  if (command) body.detail.command = shorten(command, excessOf(body))
  body.title = shorten(body.title, excessOf(body))
  return body
}
