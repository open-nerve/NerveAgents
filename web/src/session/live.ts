import type {
  ActivityEvent,
  HistoryRecord,
  LivePush,
  MessageDeltaEvent,
  TimelineRecord,
  UsageEvent,
} from '@nerveagents/protocol'

export interface PartialMessage {
  turnId: string
  messageId: string
  text: string
}

// 实时内容和长期记录经不同通道抵达。即使还没有看到片段，也要记下已完成的编号。
export class LiveTurn {
  private readonly finished = new Set<string>()
  private readonly closedTools = new Set<string>()
  private ended = false
  messages: PartialMessage[] = []
  activities: ActivityEvent[] = []
  usage: UsageEvent | undefined

  constructor(readonly turnId: string) {}

  push(event: LivePush['event']) {
    if (this.ended) return
    switch (event.kind) {
      case 'message_delta':
        this.write(event)
        break
      case 'activity': {
        const { toolCallId, status } = event
        if (this.closedTools.has(toolCallId)) return
        const others = this.activities.filter((a) => a.toolCallId !== toolCallId)
        if (status === 'completed' || status === 'failed') this.closedTools.add(toolCallId)
        else others.push(event)
        this.activities = others
        break
      }
      case 'usage':
        this.usage = event
    }
  }

  private write({ messageId, offset, text }: MessageDeltaEvent) {
    if (this.finished.has(messageId)) return
    const i = this.messages.findIndex((m) => m.messageId === messageId)
    const old = this.messages[i]?.text ?? ''
    // 有缺口时等 offset 为 0 的重报，或这条消息的完整记录。
    if (offset > old.length) return
    const next = old.slice(0, offset) + text + old.slice(offset + text.length)
    const messages = this.messages.slice()
    messages[i < 0 ? messages.length : i] = { turnId: this.turnId, messageId, text: next }
    this.messages = messages
  }

  // 断开后不沿用实时状态。同一回合重连时，还要认得已经说完的消息和做完的工具调用。
  clearLive() {
    this.messages = []
    this.activities = []
    this.usage = undefined
  }

  record(row: TimelineRecord | HistoryRecord) {
    if (this.ended || row.turnId !== this.turnId) return
    if (row.kind === 'agent_message') {
      this.finished.add(row.messageId)
      this.messages = this.messages.filter((m) => m.messageId !== row.messageId)
    }
    if (row.kind === 'turn_end') {
      this.ended = true
      this.clearLive()
    }
  }
}
