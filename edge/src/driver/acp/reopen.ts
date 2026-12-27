// 重开已有的会话：发请求，收拢重放出来的事件
import { methods, type ClientContext } from '@agentclientprotocol/sdk'
import type { DriverEvent } from '../types.js'
import { isRecord } from './translate.js'

type Activity = Extract<DriverEvent, { type: 'activity' }>

/**
 * 重放期间的事件先攒着，应答到了一起交出去。调用方要到打开完成才拿得到会话，
 * 攒着不耽误什么；同一个工具调用后来的更新并进第一次出现的那条
 */
export class Replay {
  private readonly events: DriverEvent[] = []
  private readonly activities = new Map<string, Activity>()

  add(event: DriverEvent): void {
    switch (event.type) {
      case 'activity': {
        const earlier = this.activities.get(event.toolCallId)
        if (earlier) {
          Object.assign(earlier, event)
          return
        }
        const activity: Activity = { ...event, replayed: true }
        this.activities.set(event.toolCallId, activity)
        this.events.push(activity)
        return
      }
      case 'message_delta':
      case 'message_done':
        this.events.push({ ...event, replayed: true })
        return
      default:
        this.events.push(event)
    }
  }

  /** 一个回合到头了，之后同一个编号的工具调用是另一条 */
  boundary(): void {
    this.activities.clear()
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
