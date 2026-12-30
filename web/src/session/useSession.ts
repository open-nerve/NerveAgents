import { useMemo, useSyncExternalStore } from 'react'
import type {
  ActivityEvent,
  CenterToWeb,
  RecordPage,
  Session,
  TimelineRecord,
  Turn,
  UsageEvent,
} from '@nerveagents/protocol'
import { api, ApiError } from '../api/client.js'
import type { LiveSocket } from '../api/ws.js'
import { useLiveSocket } from '../app/live.js'
import { LiveTurn, type PartialMessage } from './live.js'
import { Timeline } from './timeline.js'

export interface SessionView {
  session: Session | undefined
  records: TimelineRecord[]
  messages: PartialMessage[]
  activities: ActivityEvent[]
  usage: UsageEvent | undefined
  subscribed: boolean
  loading: boolean
  refreshing: boolean
  loadingOlder: boolean
  hasMore: boolean
  removed: boolean
  error: ApiError | undefined
  olderError: ApiError | undefined
  refresh(): Promise<void>
  loadOlder(): Promise<void>
  applyOptions(session: Session): boolean
}

const notFound = () => new ApiError('session_not_found', 404)

function sameOptions(a: Session, b: Session) {
  return (
    a.chosenOptions.model === b.chosenOptions.model &&
    a.chosenOptions.effort === b.chosenOptions.effort &&
    a.chosenOptions.mode === b.chosenOptions.mode &&
    JSON.stringify(a.options) === JSON.stringify(b.options)
  )
}

// 每个页面独立持有一份。推送和 HTTP 共用同一次合并，React 只读最近发布的快照。
class Reader {
  private timeline = new Timeline()
  private readonly ended = new Set<string>()
  private session: Session | undefined
  private turn: LiveTurn | undefined
  private latestIndex = 0
  private first: number | undefined
  private confirmed: number | undefined
  private more = false
  private reading: AbortController | undefined
  private notify: (() => void) | undefined
  private unsubscribe: (() => void) | undefined
  private readonly path: string
  private view: SessionView

  constructor(
    private readonly id: string,
    private readonly socket: LiveSocket,
  ) {
    const valid = /^[A-Za-z0-9_-]{1,128}$/.test(id)
    this.path = '/sessions/' + id
    this.view = {
      session: undefined,
      records: [],
      messages: [],
      activities: [],
      usage: undefined,
      subscribed: false,
      loading: valid,
      refreshing: false,
      loadingOlder: false,
      hasMore: false,
      removed: !valid,
      error: valid ? undefined : notFound(),
      olderError: undefined,
      refresh: () => this.read(false, true),
      loadOlder: () => this.read(true, false),
      applyOptions: () => false,
    }
  }

  snapshot = () => this.view

  connect = (notify: () => void) => {
    if (this.view.removed) return () => {}
    this.notify = notify
    const stop = this.socket.listen(this.event)
    const status = this.socket.onStatus(() => {
      if (this.socket.getStatus() !== 'online') this.disconnect()
    })
    // 注册之后才订阅，不能漏掉订阅答复或重报的实时内容。
    const unsubscribe = this.socket.subscribe(this.id)
    if (this.view.removed) unsubscribe()
    else this.unsubscribe = unsubscribe
    return () => {
      this.notify = undefined
      stop()
      status()
      this.unsubscribe?.()
      this.unsubscribe = undefined
      this.disconnect()
    }
  }

  private publish(change: Partial<SessionView> = {}) {
    const selected = this.session
    this.view = {
      ...this.view,
      ...change,
      session: selected,
      records: this.timeline.records,
      hasMore: this.more,
      messages: this.turn?.messages ?? [],
      activities: this.turn?.activities ?? [],
      usage: this.turn?.usage,
      applyOptions:
        selected === this.view.session
          ? this.view.applyOptions
          : (result) => this.apply(selected, result),
    }
    this.notify?.()
  }

  private disconnect() {
    this.reading?.abort()
    this.turn?.clearLive()
    this.publish({ subscribed: false, refreshing: false, loadingOlder: false })
  }

  private remove() {
    this.reading?.abort()
    this.session = undefined
    this.turn = undefined
    this.more = false
    this.timeline = new Timeline()
    this.publish({
      removed: true,
      subscribed: false,
      loading: false,
      refreshing: false,
      loadingOlder: false,
      error: notFound(),
      olderError: undefined,
    })
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  // /options 返回整份会话。不能让迟到的回答把新回合、标题或另一个页面的选择退回去。
  private apply(before: Session | undefined, result: Session) {
    const current = this.session
    if (!before || !this.notify || !this.view.subscribed || !current || result.id !== this.id)
      return false
    if (sameOptions(current, result)) return true
    if (before !== current) {
      void this.view.refresh()
      return false
    }
    this.session = { ...current, options: result.options, chosenOptions: result.chosenOptions }
    this.publish()
    return true
  }

  private accept(session: Session) {
    let current = session.currentTurn
    if (current && (this.ended.has(current.id) || current.index < this.latestIndex)) {
      current = this.session?.currentTurn ?? null
    }
    const previous = this.session?.currentTurn
    if (previous && previous.id !== current?.id) this.ended.add(previous.id)
    if (current) this.latestIndex = Math.max(this.latestIndex, current.index)
    this.session = { ...session, currentTurn: current }
    if (this.turn?.turnId === current?.id) return
    this.turn = current ? new LiveTurn(current.id) : undefined
    // 新回合的推送可能晚于这一回合的第一批记录。
    if (this.turn) for (const row of this.timeline.records) this.turn.record(row)
  }

  private finish(turnId: string) {
    this.ended.add(turnId)
    if (this.session?.currentTurn?.id === turnId) {
      this.session = { ...this.session, currentTurn: null }
      this.turn = undefined
    }
  }

  private updateTurn(turn: Turn) {
    if (!this.session || turn.index < this.latestIndex) return
    this.latestIndex = turn.index
    if (turn.status === 'running' || turn.status === 'awaiting_approval') {
      this.accept({ ...this.session, currentTurn: turn })
    } else {
      const previous = this.session.currentTurn
      if (previous && previous.index < turn.index) this.finish(previous.id)
      this.finish(turn.id)
    }
  }

  private merge(rows: TimelineRecord[]) {
    this.timeline.add(rows)
    for (const row of rows) {
      this.turn?.record(row)
      if (row.kind === 'turn_end') this.finish(row.turnId)
    }
  }

  private event = (event: CenterToWeb) => {
    if (this.view.removed) return
    if (event.type === 'session_removed' && event.sessionId === this.id) return this.remove()
    if (event.type === 'subscribed' && event.session.id === this.id) {
      this.accept(event.session)
      this.publish({ subscribed: true })
      void this.read(false, false)
      return
    }
    if (!this.view.subscribed) return
    if (event.type === 'session' && event.session.id === this.id) {
      if (this.session && event.session.updatedAt < this.session.updatedAt) return
      this.accept(event.session)
    } else if ('sessionId' in event && event.sessionId === this.id) {
      switch (event.type) {
        case 'record':
          this.merge([event.record])
          break
        case 'approval':
          this.timeline.answer(event.recordId, event.state)
          break
        case 'turn':
          this.updateTurn(event.turn)
          break
        case 'live':
          if (this.turn?.turnId !== event.turnId) return
          this.turn.push(event.event)
          break
        default:
          return
      }
    } else return
    this.publish()
  }

  // 往回翻和补新页共用一条读取链。重连、重新订阅或手工刷新会撤销旧链。
  private async read(older: boolean, snapshot: boolean) {
    if (!this.notify || !this.view.subscribed) return
    if (older && (!this.more || this.view.loadingOlder || this.view.refreshing)) return
    this.reading?.abort()
    const request = new AbortController()
    this.reading = request
    const signal = request.signal
    this.publish(
      older
        ? { loadingOlder: true, olderError: undefined }
        : { refreshing: true, loadingOlder: false, error: undefined },
    )
    try {
      if (snapshot) {
        const previous = this.session
        const current = await api.request<Session>('GET', this.path, undefined, { signal })
        signal.throwIfAborted()
        if (previous === this.session) this.accept(current)
      }
      if (older) await this.previous(signal)
      else await this.sync(signal)
      signal.throwIfAborted()
      this.publish({ loading: false, refreshing: false, loadingOlder: false })
    } catch (cause) {
      if (signal.aborted) return
      const error = cause instanceof ApiError ? cause : new ApiError('internal')
      if (error.code === 'session_not_found') return this.remove()
      this.publish(
        older
          ? { olderError: error, loadingOlder: false }
          : { error, loading: false, refreshing: false },
      )
    } finally {
      if (this.reading === request) this.reading = undefined
    }
  }

  private async page(signal: AbortSignal, query = '') {
    const page = await api.request<RecordPage>('GET', this.path + '/records' + query, undefined, {
      signal,
    })
    signal.throwIfAborted()
    if (page.hasMore && !page.records.length) throw new ApiError('internal')
    if (page.records.some((row) => !Number.isSafeInteger(row.id) || row.id < 1))
      throw new ApiError('internal')
    this.merge(page.records)
    return page
  }

  private async previous(signal: AbortSignal) {
    const before = this.first!
    const page = await this.page(signal, '?before=' + before)
    signal.throwIfAborted()
    const first = page.records[0]?.id
    if (first !== undefined && first >= before) throw new ApiError('internal')
    this.first = first ?? before
    this.more = page.hasMore
    this.publish({ olderError: undefined })
  }

  private async sync(signal: AbortSignal) {
    if (this.confirmed === undefined) {
      // 只用 HTTP 确认的边界翻页。请求期间可收到任意编号的推送。
      const page = await this.page(signal)
      signal.throwIfAborted()
      this.first = page.records[0]?.id
      this.more = page.hasMore
      this.confirmed = page.records.at(-1)?.id ?? 0
    } else {
      let after = this.timeline.after(this.confirmed)
      for (;;) {
        // 中心拒绝 after=0。若上次为空或第 1 条仍待审批，先查后续，再核实编号 1。
        // 反过来查，首条消息刚好在两次读取之间写入时，进度会永久越过它。
        const cursor = Math.max(1, after)
        const page = await this.page(signal, '?after=' + cursor)
        signal.throwIfAborted()
        const last = page.records.at(-1)?.id
        if (page.hasMore && last !== undefined && last <= cursor) throw new ApiError('internal')
        if (after === 0) {
          await this.page(signal, '?before=2')
          signal.throwIfAborted()
        }
        // 空会话不能凭查询参数跳过编号 1。若只读到第 1 条，下次 timeline.after 会计入它。
        this.confirmed = Math.max(after, last ?? 0)
        if (!page.hasMore) break
        after = this.confirmed
        this.publish()
      }
    }
    while (this.more) {
      // 首次读取被打断后，推送留下的记录可能早于重试读到的最新一页。
      // 一直往前读到那条记录，补齐中间漏掉的内容，也重新核实那条审批的状态。
      const gap = this.timeline.records[0]!.id < this.first!
      // 一次可能有多个待审批，甚至都在更早的页。找到本回合的开头为止。
      const active = this.session?.currentTurn
      const approvals =
        active?.status === 'awaiting_approval' &&
        !this.timeline.records.some(
          (row) => row.turnId === active.id && row.kind === 'user_message',
        )
      if (!gap && !approvals) break
      await this.previous(signal)
      signal.throwIfAborted()
    }
  }
}

export function useSession(sessionId: string): SessionView {
  const socket = useLiveSocket()
  const reader = useMemo(() => new Reader(sessionId, socket), [sessionId, socket])
  return useSyncExternalStore(reader.connect, reader.snapshot)
}
