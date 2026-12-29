// 把一段一段来的文字拼成整条消息。实时内容和最后的记录出自同一份文字，所以一定对得上
import type { MessageDeltaEvent } from '@nerveagents/protocol'
import { clean, dropNul, fit, isHigh, MAX_TEXT_BYTES } from './limits.js'

export interface Message {
  messageId: string
  text: string
  truncated?: true
}

interface Unfinished {
  text: string
  /** 离上限还有多少字节 */
  room: number
  truncated: boolean
  /** 一个字符的两个代码单元可能分在两段里：前一半先留着，后一半来了再用 */
  half: string
}

const delta = (messageId: string, offset: number, text: string): MessageDeltaEvent => ({
  kind: 'message_delta',
  messageId,
  offset,
  text,
})

export class Assembler {
  private readonly messages = new Map<string, Unfinished>()

  constructor(private readonly maxBytes = MAX_TEXT_BYTES) {}

  /** 加上一段，返回要实时发出去的部分。到了上限以后的都不要了，实时的也停在那里 */
  add(nativeId: string, piece: string): MessageDeltaEvent | undefined {
    const messageId = clean(nativeId)
    let message = this.messages.get(messageId)
    if (!message) {
      message = { text: '', room: this.maxBytes, truncated: false, half: '' }
      this.messages.set(messageId, message)
    }
    if (message.truncated) return undefined
    const text = message.half + dropNul(piece)
    const end = isHigh(text.charCodeAt(text.length - 1)) ? text.length - 1 : text.length
    message.half = text.slice(end)
    // 到这里还落单的，另一半不会来了。换掉以后长度不变
    const whole = text.slice(0, end).toWellFormed()

    const { length, bytes } = fit(whole, message.room)
    message.truncated = length < whole.length
    if (length === 0) return undefined
    const offset = message.text.length
    const added = whole.slice(0, length)
    message.text += added
    message.room -= bytes
    return delta(messageId, offset, added)
  }

  /** 这条消息说完了。没有文字的返回 undefined */
  finish(nativeId: string): Message | undefined {
    const messageId = clean(nativeId)
    const message = this.messages.get(messageId)
    this.messages.delete(messageId)
    if (!message?.text) return undefined
    const { text, truncated } = message
    return { messageId, text, ...(truncated && { truncated }) }
  }

  finishAll(): Message[] {
    return [...this.messages.keys()].flatMap((messageId) => this.finish(messageId) ?? [])
  }

  /** 没说完的，每条从头到现在的整段 */
  unfinished(): MessageDeltaEvent[] {
    return [...this.messages].flatMap(([messageId, { text }]) =>
      text ? [delta(messageId, 0, text)] : [],
    )
  }
}
