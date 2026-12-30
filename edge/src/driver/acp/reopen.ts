// 重开已有的会话：发请求，收拢重放出来的事件
import { methods, type ClientContext } from '@agentclientprotocol/sdk'
import type { DriverEvent } from '../types.js'
import { isRecord } from './translate.js'

type Activity = Extract<DriverEvent, { type: 'activity' }>
type TurnStarted = Extract<DriverEvent, { type: 'turn_started' }>

/**
 * 重放期间的事件先攒着，应答到了一起交出去。调用方要到打开完成才拿得到会话，
 * 攒着不耽误什么；同一个工具调用后来的更新并进第一次出现的那条
 */
export class Replay {
  private readonly events: DriverEvent[] = []
  private readonly activities = new Map<string, Activity>()
  /** 最近一条用户消息，agent 还没有接话。它的下一段可能还没来 */
  private user: { messageId: unknown; started: TurnStarted } | undefined

  add(event: DriverEvent): void {
    switch (event.type) {
      case 'activity': {
        this.user = undefined
        const earlier = this.activities.get(event.callKey)
        if (earlier) {
          // 仅合并驱动已核实的同一行变化，不让迟到字段覆盖位置或身份。
          earlier.summary = event.summary
          earlier.ref = event.ref
          return
        }
        const activity: Activity = { ...event, first: true, replayed: true }
        this.activities.set(event.callKey, activity)
        this.events.push(activity)
        return
      }
      case 'message_delta':
      case 'message_done':
        this.user = undefined
        this.events.push({ ...event, replayed: true })
        return
      default:
        this.events.push(event)
    }
  }

  /** 用户消息的一段。一条消息可能分几段来，不是文字的（图片、链接）只算有这条消息 */
  userChunk({ messageId, content }: Record<string, unknown>): void {
    const isText = isRecord(content) && content.type === 'text' && typeof content.text === 'string'
    const text = isText ? (content.text as string) : ''
    if (this.user && this.user.messageId === messageId) {
      this.user.started.text += text
      return
    }
    // 上一个回合到头了，之后同一个编号的工具调用是另一条
    this.activities.clear()
    const started: TurnStarted = { type: 'turn_started', replayed: true, text }
    this.user = { messageId, started }
    this.events.push(started)
  }

  finish(): DriverEvent[] {
    return this.events
  }
}

/** 带历史用 session/load，不带用 session/resume。返回应答里的可选项 */
export async function reopenSession(
  agent: ClientContext,
  input: { sessionId: string; cwd: string; history: boolean },
): Promise<unknown> {
  const params = { sessionId: input.sessionId, cwd: input.cwd, mcpServers: [] }
  const response: unknown = input.history
    ? await agent.request(methods.agent.session.load, params)
    : await agent.request(methods.agent.session.resume, params)
  return isRecord(response) ? response.configOptions : undefined
}
