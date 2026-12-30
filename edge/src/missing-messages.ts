// 从重放里找出被打断的回合，和其中没有记下的话
import type { DriverEvent } from './driver/types.js'
import { parseSegmentId, segmentId } from './driver/segments.js'
import { Assembler, type Message } from './session/assembler.js'
import { clean, fit, MAX_TEXT_BYTES } from './session/limits.js'
import { hashPrompt, type MarkedMessage, type RunningTurn } from './store/running-turns.js'

type Marks = Pick<RunningTurn, 'nativeIds' | 'promptHash' | 'legacy'>

const baseOf = (id: string) => parseSegmentId(clean(id)).base

/**
 * 先认消息的编号：用户可能在终端里又说了一遍同样的话。没有编号认得出来的，才找最后一个文字一样的。
 * 一条都还没记下、又在终端里说了同样的话，就分不出来了，会当成终端里的那个
 */
function turnOf(events: DriverEvent[], { nativeIds, promptHash, legacy }: Marks): DriverEvent[] {
  const turns: { text: string; events: DriverEvent[] }[] = []
  for (const event of events) {
    if (event.type === 'turn_started') turns.push({ text: event.text, events: [] })
    else turns.at(-1)?.events.push(event)
  }
  const marked = new Set(nativeIds.map(({ nativeId }) => baseOf(nativeId)))
  const isMarked = (event: DriverEvent) =>
    event.type === 'message_delta' && marked.has(baseOf(event.messageId))
  if (legacy) {
    const matches = turns.filter((turn) => turn.events.some(isMarked))
    return matches.length === 1 && hashPrompt(matches[0]!.text) === promptHash
      ? matches[0]!.events
      : []
  }
  const found =
    turns.findLast((turn) => turn.events.some(isMarked)) ??
    turns.findLast(({ text }) => hashPrompt(text) === promptHash)
  return found?.events ?? []
}

/** 说完了的每一段，和平时一样处理过，只是还没有截断 */
function wholeMessages(events: DriverEvent[]): Message[] {
  const texts = new Assembler(Infinity)
  return events.flatMap((event) => {
    if (event.type === 'message_delta') texts.add(event.messageId, event.text)
    return event.type === 'message_done' ? (texts.finish(event.messageId) ?? []) : []
  })
}

// 重放允许相邻同号片段重新分段。跨消息的顺序和切换位置必须原样保留，
// 否则即使按编号各自算出的摘要都相同，也不能补录最后一段和它之后的文字。
function orderedPrefix(segments: Message[], marks: MarkedMessage[]) {
  let i = 0
  let offset = 0
  for (const { nativeId, length, hash } of marks) {
    let left = length
    const chunks: string[] = []
    while (left > 0) {
      const part = segments[i]
      if (!part || baseOf(part.messageId) !== baseOf(nativeId)) return false
      const take = Math.min(left, part.text.length - offset)
      chunks.push(part.text.slice(offset, offset + take))
      offset += take
      left -= take
      if (offset === part.text.length) {
        i++
        offset = 0
      }
    }
    if (!length || hashPrompt(chunks.join('')) !== hash) return false
  }
  return marks.length > 0
}

/**
 * 记下的几段在 `text` 里到哪里为止，`last` 是其中最后一段。`text` 是整条，各段连在一起。
 * 对不上返回 undefined
 */
function recordedIn(
  text: string,
  marks: MarkedMessage[],
): { end: number; last?: string } | undefined {
  let end = 0
  let last: string | undefined
  for (const { length, hash } of marks) {
    // 前一段截断过，不知道少了多少，这一段在哪里就找不到了
    if (end === Infinity) return { end }
    last = text.slice(end, end + length)
    if (hashPrompt(last) !== hash) return undefined
    const rest = text.slice(end)
    // 只多看一个完整字符。反复扫到整条消息末尾会使分段很多的回合恢复很慢。
    const isCut =
      length < rest.length && fit(rest.slice(0, length + 2), MAX_TEXT_BYTES).length === length
    if (isCut) last = rest
    // 截断过的这条消息，后面的都不要了
    end = isCut ? Infinity : end + length
  }
  return { end, ...(last !== undefined && { last }) }
}

/**
 * 重放可能把隔开的几段合成一段，也可能照样分开。所以每条消息先把各段连起来，去掉开头已经记下的，
 * 剩下的接着编后缀。`differing` 是和记下的对不上的有几条：当作已经记全
 */
export function missingMessages(
  events: DriverEvent[],
  marks: Marks,
): { messages: Message[]; differing: number } {
  const segments = wholeMessages(turnOf(events, marks))
  if (marks.legacy && !orderedPrefix(segments, marks.nativeIds))
    return { messages: [], differing: 1 }
  const messages: Message[] = []
  /** 和平时一样截断 */
  const add = (id: string, text: string) => {
    const texts = new Assembler()
    texts.add(id, text)
    messages.push(...texts.finishAll())
  }
  const last = marks.nativeIds.at(-1)
  let differing = 0
  let matched = 0
  // 原号相同的段收在一起算已记下的长度，输出时仍按重放顺序。
  const progress = new Map<
    string,
    { parts: string[]; own: MarkedMessage[]; recorded: number; n: number }
  >()
  for (const { messageId, text } of segments) {
    const base = baseOf(messageId)
    const entry = progress.get(base)
    if (entry) entry.parts.push(text)
    else progress.set(base, { parts: [text], own: [], recorded: 0, n: 0 })
  }
  for (const mark of marks.nativeIds) {
    const { base, n } = parseSegmentId(clean(mark.nativeId))
    const entry = progress.get(base)
    if (!entry) continue
    entry.own.push(mark)
    entry.n = Math.max(entry.n, n)
  }
  for (const entry of progress.values()) {
    const { own, parts } = entry
    const text = parts.join('')
    const recorded = recordedIn(text, own)
    if (!recorded) differing++
    else matched += own.length
    // 标记写在记录之前，最后一条可能还没有记录。再记一次，中心去掉重复的
    if (last && own.includes(last)) add(last.nativeId, recorded?.last ?? '')
    entry.recorded = recorded?.end ?? Infinity
  }
  // 首版原生编号可能在不同回合复用。必须确实重放了同一个回合的已记消息，不能只凭同名片段补后文。
  if (marks.legacy && (!matched || matched !== marks.nativeIds.length))
    return { messages: [], differing }
  for (const { messageId, text } of segments) {
    const { base, n } = parseSegmentId(messageId)
    const own = progress.get(base)!
    const rest = text.slice(own.recorded)
    own.recorded = Math.max(0, own.recorded - text.length)
    if (rest.trim() === '') continue
    own.n = Math.max(n, own.n + 1)
    add(segmentId(base, own.n), rest)
  }
  return { messages, differing }
}
