// 记录里的内容有多大、怎么截短。大小都是编码成 JSON 之后的 UTF-8 字节数
/// <reference lib="es2024.string" />
import type { ApprovalDetail, ApprovalRequestedBody } from '@nerveagents/protocol'
import { countItems, MAX_LIST_ITEMS } from '../list-items.js'

const MAX_BODY_BYTES = 1024 * 1024
/** 一段文字的上限。它编码后两头的引号也算在 1 MiB 里 */
export const MAX_TEXT_BYTES = MAX_BODY_BYTES - 2
/** 审批里的目录、工具种类、选项文字，还有会话标题的上限，同样算上引号 */
export const MAX_LABEL_BYTES = 4096 - 2
const MAX_FILES = 1000
/** 审批里的 `paths` 和 `notes` 各最多这么多条：中心收的一条消息，里面的列表加起来有上限 */
const MAX_ITEMS = 1000
/** 审批里的标题、`otherInput`、`notes` 合计、`paths` 合计的上限，算上引号和括号 */
const MAX_EXTRA_BYTES = 64 * 1024
/** `otherInput` 里的一段文字至少留这么多，再短就看不出是什么了 */
const MIN_PIECE_BYTES = 64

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

export const limitText = (text: string, room: number) => text.slice(0, fit(text, room).length)

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
/** 一段文字编码后多少字节，不算两头的引号 */
const bytesOf = (text: string) => sizeOf(text) - 2

/** 截掉末尾，让编码后至少少 `excess` 个字节；不够少就截空 */
const shorten = (text: string, excess: number) =>
  excess <= 0 ? text : text.slice(0, fit(text, bytesOf(text) - excess).length)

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

/** 每段最多留多少字节，加起来才不超过 `room`：短的都不动，长的截到一样长 */
const share = (texts: string[], room: number) => {
  const sizes = texts.map(bytesOf)
  return most(
    Math.max(0, room),
    (each) => sizes.reduce((sum, size) => sum + Math.min(size, each), 0) <= room,
  )
}

/** 最多留 `room` 个字节，截过的以 … 结尾。`tidy` 去掉截断的地方剩下的半个东西 */
const shortenTo = (text: string, room: number, tidy = (cut: string) => cut) =>
  bytesOf(text) <= room ? text : `${tidy(limitText(text, room - 3))}…`

/** 太多时从末尾去掉，太大时长的各自截短：很长的一条不能挤掉别的 */
function limitNotes(notes: string[]): string[] {
  if (notes.length <= MAX_ITEMS && sizeOf(notes) <= MAX_EXTRA_BYTES) return notes
  const kept = notes.slice(0, MAX_ITEMS)
  // 除了内容，每条还有引号和逗号。条数有上限，所以每条总能分到几十个字节
  const each = share(kept, MAX_EXTRA_BYTES - 1 - 3 * kept.length)
  return kept.map((note) => shortenTo(note, each))
}

/** 半截的路径是另一个地方，只能整条去掉。先去掉最长的，很长的一条就挤不掉别的。`paths` 里没有重复 */
function limitPaths(paths: string[]): string[] {
  const sized = paths.map((path) => ({ path, size: sizeOf(path) + 1 }))
  const fitting = new Set<string>()
  let room = MAX_EXTRA_BYTES - 1
  for (const { path, size } of sized.sort((a, b) => a.size - b.size)) {
    if (size > room) break
    room -= size
    fitting.add(path)
  }
  if (fitting.size === paths.length && paths.length <= MAX_ITEMS) return paths
  return paths.filter((path) => fitting.has(path)).slice(0, MAX_ITEMS)
}

/** 把 JSON 文字拆开：每段字符串（连字段名）的内容，和它们周围的部分。引号算在周围 */
function splitJson(json: string): { around: string[]; texts: string[] } {
  const around: string[] = []
  const texts: string[] = []
  let start = 0
  let next = json.indexOf('"')
  // 一段字符串光是引号就占 4 个字节。再多的反正放不下，不再拆
  while (next >= 0 && texts.length * 4 < MAX_EXTRA_BYTES) {
    let end = next + 1
    while (end < json.length && json[end] !== '"') end += json[end] === '\\' ? 2 : 1
    around.push(json.slice(start, next + 1))
    texts.push(json.slice(next + 1, end))
    start = end
    next = json.indexOf('"', end + 1)
  }
  return { around: [...around, json.slice(start)], texts }
}

/** 不留下半个转义符。成对的反斜杠是完整的 */
const dropHalfEscape = (text: string) =>
  text.replace(/(?<!\\)((?:\\\\)*)\\(?:u[\da-f]{0,3})?$/i, '$1')

/**
 * 先把里面的长文字各自截短，这样每个字段都还在；放不下就去掉缩进，嵌套很深时它比内容还长；
 * 再放不下才从末尾截
 */
function limitInput(json: string): string {
  const room = MAX_EXTRA_BYTES - 2
  if (bytesOf(json) <= room) return json
  const { around, texts } = splitJson(json)
  let whole = ''
  for (const rest of [around, around.map((part) => part.replace(/\s+/g, ''))]) {
    const each = Math.max(MIN_PIECE_BYTES, share(texts, room - bytesOf(rest.join(''))))
    const cut = texts.map((text) => shortenTo(text, each, dropHalfEscape))
    whole = rest.map((part, i) => part + (cut[i] ?? '')).join('')
    if (bytesOf(whole) <= room) return whole
  }
  return limitText(whole, room)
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

/** 去掉存不了的字符，各项截到自己的上限。命令和改动只有合起来的上限，由 `limitApproval` 截 */
function cleanApproval(body: ApprovalRequestedBody): ApprovalRequestedBody {
  const { command, cwd, diffs, paths = [], notes = [], otherInput = '', ...rest } = body.detail
  let cut = false
  const limited = <T>(whole: T, limit: (whole: T) => T): T => {
    const kept = limit(whole)
    cut ||= kept !== whole
    return kept
  }
  // 清理也可能改变命令、路径或文件内容。和超长被截掉一样，要提醒用户没有显示全。
  const cleaned = (text: string) => limited(text, clean)
  const cleanAll = (texts: string[]) => texts.map(cleaned).filter((text) => text !== '')
  const label = (text: string) =>
    limited(cleaned(text), (whole) => limitText(whole, MAX_LABEL_BYTES))
  const toolKind = label(body.toolKind)
  const dir = cwd && label(cwd)
  const title = limited(cleaned(body.title), (whole) => limitText(whole, MAX_EXTRA_BYTES - 2))
  const options = body.options
    // 编号要原样还给 agent，不能改也不能截。中心存不了的编号选了也没用，不给人看
    .filter(({ optionId }) => optionId === cleaned(optionId))
    .map((option) => ({ ...option, label: label(option.label) }))
  const extras = {
    paths: limited([...new Set(cleanAll(paths))], limitPaths),
    notes: limited(cleanAll(notes), limitNotes),
    otherInput: limited(cleaned(otherInput), limitInput),
  }
  return {
    approvalId: body.approvalId,
    toolKind,
    title,
    detail: compact({
      ...rest,
      ...(command !== undefined && { command: cleaned(command) }),
      ...(dir && { cwd: dir }),
      ...(diffs && {
        diffs: diffs.map(({ path, oldText, newText, ...mark }) => ({
          ...mark,
          path: cleaned(path),
          oldText: oldText === null ? null : cleaned(oldText),
          newText: cleaned(newText),
        })),
      }),
      ...extras,
      ...(cut ? { truncated: true as const } : {}),
    }),
    options,
  }
}

/**
 * 审批截到放得下为止：先从后往前去掉文件，它们的路径补进 `paths`；再截命令。
 * 标题和附带的 `paths`、`notes`、`otherInput` 只有自己的上限，不因为命令长而变少：
 * 不然一条很长的命令就能把跟着它的权限挤掉，用户看不到
 */
function shrinkApproval(
  whole: ApprovalRequestedBody,
  budget: number,
): ApprovalRequestedBody | undefined {
  const { diffs = [], paths = [] } = whole.detail
  const excessOf = (body: ApprovalRequestedBody) => sizeOf(body) - budget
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
  // 选项编号不能截断。文件和命令都去掉仍超限时，不能把这个审批交给用户。
  return excessOf(body) <= 0 ? body : undefined
}

/** 无法安全显示或单独成批也传不出去的审批，在写入回合标记之前拒绝。 */
export function limitApproval(
  input: ApprovalRequestedBody,
  callKey?: string,
): ApprovalRequestedBody | undefined {
  // 关联在正文外独立传输。原编号不能清洗、截短或挪进审批内容。
  if (callKey !== undefined && !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(callKey)) return
  const budget = MAX_BODY_BYTES - (callKey ? sizeOf({ callKey }) - 1 : 0)
  const whole = cleanApproval(input)
  if (whole.detail.diffs?.some((diff) => !diff.path)) return
  const body = shrinkApproval(whole, budget)
  // 记录本身也是 records 数组的一项。同批的其他记录由打包时另算。
  if (body && countItems(body) + 1 <= MAX_LIST_ITEMS) return body
}
