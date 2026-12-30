import type {
  ApprovalRow,
  HistoryRecord,
  HistoryPage,
  Session,
  TimelineChange,
  Turn,
  TurnCoverage,
  UsageEvent,
} from '@nerveagents/protocol'
import { api, ApiError } from '../api/client.js'
import { isHistoryVersion, type LiveEvent, type LiveSocket } from '../api/ws.js'
import { LiveTurn, type PartialMessage } from './live.js'
import {
  HistoryPages,
  HistoryMismatch,
  Invalidated,
  check,
  compare,
  decimal,
  newer,
  type Move,
  type Range,
} from './history-pages.js'

export interface MemberWindow extends Range {
  revision: string | undefined
  loading: boolean
  error: ApiError | undefined
}

export interface HistoryView {
  session: Session | undefined
  records: HistoryRecord[]
  members: ReadonlyMap<string, MemberWindow>
  turns: ReadonlyMap<string, TurnCoverage>
  messages: PartialMessage[]
  usage: UsageEvent | undefined
  cards: ReadonlyMap<string, ApprovalRow>
  pending: ApprovalRow[]
  // 慢网下的新卡和暂时消失的旧卡只供定位，核对完成前不能据此答复。
  pendingPreview: ReadonlyMap<string, ApprovalRow>
  pendingRead: number
  pendingIssued: number
  currentPendingIssued(): number
  pendingRevision: string | undefined
  pendingError: ApiError | undefined
  generation: number
  epoch: string | undefined
  confirmed: string | undefined
  subscribed: boolean
  mismatch: boolean
  loading: boolean
  refreshing: boolean
  loadingOlder: boolean
  hasMore: boolean
  gapBefore: string | undefined
  removed: boolean
  error: ApiError | undefined
  olderError: ApiError | undefined
  refresh(): Promise<void>
  loadOlder(): Promise<void>
  loadMembers(id: string, move?: 'before' | 'after' | 'refresh'): Promise<void>
  locate(recordId: string, segmentId?: string): Promise<void>
  applyOptions(session: Session): boolean
}

const empty = () => ({
  records: [],
  members: new Map(),
  turns: new Map(),
  cards: new Map(),
  pending: [],
  pendingPreview: new Map(),
  messages: [],
  usage: undefined,
  confirmed: undefined,
  gapBefore: undefined,
  hasMore: false,
})
const notFound = () => new ApiError('session_not_found', 404)

interface Boundary {
  first: string
  more: boolean
}
interface Anchor extends Boundary {
  last: string
  temporary: Set<string>
}

// 主窗口的相交段可能早于 first，不能按编号清除。只移走定位页独有的行。
function temporaryRows(pages: HistoryPage[], retained: HistoryRecord[]) {
  const ids = new Set(
    pages.flatMap((page) => [...page.records, ...page.segments].map((r) => r.recordId)),
  )
  for (const row of retained) ids.delete(row.recordId)
  return ids
}
interface Scope {
  pages: HistoryPages
  target: string
  sync?: Promise<void>
  pending?: Promise<void>
  recheck?: boolean
  force?: boolean
  jobs: Map<string, { task: Promise<void>; seeking: boolean }>
}

export class History {
  private view: HistoryView
  private scope: Scope | undefined
  private notify: (() => void) | undefined
  private unsubscribe: (() => void) | undefined
  private primary: Boundary | undefined
  private anchor: Anchor | undefined
  // 未加载的历史只留最低修订号，不把局部更新当成最新的追加行。
  private floors = new Map<string, string>()
  private live = new Map<string, LiveTurn>()
  private ended = new Set<string>()
  private latest = 0
  private lastSeen = '0'
  private readonly path: string

  constructor(
    private readonly id: string,
    private readonly socket: LiveSocket,
  ) {
    const valid = /^[A-Za-z0-9_-]{1,128}$/.test(id)
    this.path = '/sessions/' + id
    this.view = {
      ...empty(),
      session: undefined,
      subscribed: false,
      loading: valid,
      removed: !valid,
      mismatch: false,
      pendingRevision: undefined,
      pendingError: undefined,
      pendingRead: 0,
      pendingIssued: 0,
      currentPendingIssued: () => this.view.pendingIssued,
      generation: 0,
      epoch: undefined,
      refreshing: false,
      loadingOlder: false,
      error: valid ? undefined : notFound(),
      olderError: undefined,
      refresh: () => this.refresh(),
      loadOlder: () => this.older(),
      loadMembers: (id, move) => this.members(id, move),
      locate: (id, segment) => this.locate(id, segment),
      applyOptions: () => false,
    }
  }
  snapshot = () => this.view
  connect = (notify: () => void) => {
    if (this.view.removed) return () => {}
    this.notify = notify
    const stop = this.socket.listen(this.event)
    const status = () => {
      const value = this.socket.getStatus()
      if (value === 'mismatch') this.disconnect({ mismatch: true })
      else if (value !== 'online' && this.scope) this.disconnect()
    }
    const unwatch = this.socket.onStatus(status)
    status()
    const unsub = this.socket.subscribe(this.id)
    if (this.view.removed) unsub()
    else this.unsubscribe = unsub
    return () => {
      this.notify = undefined
      stop()
      unwatch()
      this.unsubscribe?.()
      this.unsubscribe = undefined
      this.disconnect()
    }
  }

  private publish(patch: Partial<HistoryView>) {
    this.view = { ...this.view, ...patch }
    this.notify?.()
  }

  private disconnect(change: Partial<HistoryView> = {}) {
    if (this.scope) {
      this.lastSeen = this.scope.pages.seen
      this.scope.pages.controller.abort()
    }
    this.scope = undefined
    this.live.clear()
    this.publish({
      subscribed: false,
      pendingRevision: undefined,
      pendingPreview: new Map(),
      generation: this.view.generation + 1,
      members: new Map(
        [...this.view.members].map(([id, window]) => [id, { ...window, loading: false }]),
      ),
      refreshing: false,
      loadingOlder: false,
      messages: [],
      usage: undefined,
      applyOptions: () => false,
      ...change,
    })
  }
  private remove() {
    this.disconnect({
      ...empty(),
      removed: true,
      loading: false,
      session: undefined,
      error: notFound(),
    })
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }
  private mismatch() {
    this.disconnect({ mismatch: true, loading: false })
    this.socket.mismatch?.()
  }
  private invalidate() {
    this.disconnect()
    this.socket.reconnect?.()
  }
  private fail(scope: Scope, cause: unknown, report: (error: ApiError) => void) {
    if (this.scope !== scope) return
    if (cause instanceof HistoryMismatch) return this.mismatch()
    const error = cause instanceof ApiError ? cause : new ApiError('internal')
    if (error.code === 'session_not_found') return this.remove()
    if (cause instanceof Invalidated || error.code === 'invalid_request') return this.invalidate()
    report(error)
  }
  private begin(session: Session, epoch: string, revision: string) {
    const replace =
      this.view.epoch !== epoch || newer(this.scope?.pages.seen ?? this.lastSeen, revision)
    if (this.scope) this.disconnect()
    if (replace) {
      this.primary = undefined
      this.anchor = undefined
      this.floors.clear()
      this.ended.clear()
      this.latest = 0
      this.view = { ...this.view, ...empty(), session: undefined }
    }
    const scope: Scope = {
      pages: new HistoryPages(this.path, epoch, revision),
      target: revision,
      jobs: new Map(),
    }
    this.scope = scope
    this.view = {
      ...this.view,
      epoch,
      // 断线后保留可见文字，但只有这次订阅重新读取到的行可以用于操作。
      members: new Map(
        [...this.view.members].map(([id, window]) => [id, { ...window, revision: undefined }]),
      ),
      cards: new Map(),
      pendingPreview: new Map(),
      generation: this.view.generation + 1,
      confirmed: undefined,
      loading: true,
      pendingRevision: undefined,
      pendingError: undefined,
      error: undefined,
      olderError: undefined,
      subscribed: true,
    }
    this.accept(session)
    void this.pending(scope)
    void this.sync(scope)
  }

  private apply(scope: Scope, previous: Session, result: Session) {
    if (this.scope !== scope || result.id !== this.id) return false
    const current = this.view.session
    if (!current) return false
    if (current !== previous) {
      if (
        JSON.stringify([current.options, current.chosenOptions]) ===
        JSON.stringify([result.options, result.chosenOptions])
      )
        return true
      void this.refresh()
      return false
    }
    this.accept({ ...current, options: result.options, chosenOptions: result.chosenOptions })
    return true
  }
  private accept(session: Session) {
    const scope = this.scope!
    const current = session.currentTurn
    if (current && (current.index < this.latest || this.ended.has(current.id))) {
      session = { ...session, currentTurn: this.view.session?.currentTurn ?? null }
    } else if (current) {
      this.latest = current.index
      if (!this.live.has(current.id)) {
        const turn = new LiveTurn(current.id)
        for (const row of this.view.records) turn.record(row)
        this.live.set(current.id, turn)
      }
    }
    const turn = this.live.get(session.currentTurn?.id ?? '')
    this.publish({
      session,
      usage: turn?.usage,
      applyOptions: (result) => this.apply(scope, session, result),
    })
  }
  private turn(turn: Turn) {
    const session = this.view.session
    if (!session || turn.index < this.latest) return
    this.latest = turn.index
    if (turn.status === 'running' || turn.status === 'awaiting_approval') {
      this.accept({ ...session, currentTurn: turn })
    } else {
      this.ended.add(turn.id)
      this.accept({ ...session, currentTurn: null })
    }
  }

  private event = (e: LiveEvent) => {
    if (this.view.removed || this.view.mismatch) return
    if (e.type === 'session_removed' && e.sessionId === this.id) return this.remove()
    if (e.type === 'subscribed' && e.session.id === this.id) {
      if (!('view' in e) || !isHistoryVersion(e)) return this.mismatch()
      this.begin(e.session, e.epoch, e.revision)
      return
    }
    const scope = this.scope
    if (!scope) return
    if (e.type === 'session' && e.session.id === this.id) {
      if (!this.view.session || e.session.updatedAt >= this.view.session.updatedAt)
        this.accept(e.session)
      return
    }
    if (!('sessionId' in e) || e.sessionId !== this.id) return
    if (e.type === 'timeline_changed') {
      if (!isHistoryVersion(e)) return this.mismatch()
      if (e.epoch !== scope.pages.epoch) return this.invalidate()
      if (newer(e.revision, scope.target)) {
        scope.target = e.revision
        if (newer(e.revision, scope.pages.seen)) scope.pages.seen = e.revision
        void this.sync(scope)
        void this.pending(scope)
      }
    } else if (e.type === 'turn') this.turn(e.turn)
    else if (e.type === 'live') {
      const turn = this.live.get(e.turnId)
      if (!turn || this.view.session?.currentTurn?.id !== e.turnId) return
      turn.push(e.event)
      this.publish({ usage: turn.usage, messages: this.messages() })
    }
  }
  private messages() {
    return [...this.live.values()].flatMap((t) => t.messages)
  }

  // 原卡与段外待办取同一个最新版。来自独立页的低版本不能复活已答卡。
  private cards(rows: ApprovalRow[], pending?: ApprovalRow[]) {
    const cards = new Map(this.view.cards)
    for (const row of rows) {
      const key = row.body.approvalId,
        previous = cards.get(key)
      if (!previous || newer(row.revision, previous.revision)) cards.set(key, row)
    }
    const replace = <T extends HistoryRecord | Range['records'][number]>(row: T) =>
      row.kind === 'approval' ? (cards.get(row.body.approvalId) ?? row) : row
    const members = new Map(this.view.members)
    for (const [key, value] of members) {
      if (value.records.some((row) => row.kind === 'approval' && replace(row) !== row))
        members.set(key, { ...value, records: value.records.map(replace) })
    }
    this.view = {
      ...this.view,
      cards,
      members,
      records: this.view.records.map(replace),
      pending: (pending ?? this.view.pending)
        .map((row) => cards.get(row.body.approvalId) ?? row)
        .filter((r) => r.body.state.status === 'pending'),
    }
  }

  // 整页还在追赶，但已答、失效或占用是单卡的限制性证据。
  // 只合并这些变化。迟到的空闲状态不能释放已知占用。
  private restrict(rows: ApprovalRow[]) {
    const changes = rows.filter((r) => r.body.state.status !== 'pending' || r.answerCommandId)
    if (changes.length) this.cards(changes)
  }

  // 返回这次变旧的成员窗口，供主同步和上翻读取分别发起刷新。
  private merge(rows: TimelineChange[], snapshot = false) {
    const records = new Map(this.view.records.map((r) => [r.recordId, r]))
    const turns = new Map(this.view.turns)
    const changed: string[] = []
    const approvals: ApprovalRow[] = []
    let ended = false
    for (const row of rows) {
      if (row.kind === 'turn') {
        const previous = turns.get(row.turnId)
        if (!previous || newer(row.revision, previous.revision)) turns.set(row.turnId, row)
        continue
      }
      const id = row.recordId
      const previous = records.get(id)
      if (previous && !newer(row.revision, previous.revision)) continue
      if (!snapshot && !previous && this.primary && newer(this.primary.first, id)) {
        this.floors.set(id, row.revision)
        continue
      }
      this.floors.delete(id)
      records.set(id, row)
      if (row.kind === 'segment' && this.view.members.has(id)) changed.push(id)
      if (row.kind === 'approval') approvals.push(row)
      this.live.get(row.turnId)?.record(row)
      if (row.kind === 'turn_end') {
        this.ended.add(row.turnId)
        this.live.delete(row.turnId)
        if (this.view.session?.currentTurn?.id === row.turnId) ended = true
      }
    }
    this.view = {
      ...this.view,
      records: [...records.values()].sort(compare),
      turns,
      messages: this.messages(),
    }
    if (approvals.length) this.cards(approvals)
    if (ended) this.accept({ ...this.view.session!, currentTurn: null })
    return changed
  }

  private pending(scope: Scope, force = false) {
    if (scope.pending) {
      if (force) scope.recheck = true
      return scope.pending
    }
    scope.pending = (async () => {
      try {
        for (;;) {
          scope.recheck = false
          const pendingRead = this.view.pendingIssued + 1
          this.publish({ pendingIssued: pendingRead })
          const page = await scope.pages.pending()
          if (this.scope !== scope) return
          this.observe(scope)
          // 上一页的空闲卡可能已被另一页面占用，不能把跨过已知更新的旧页当成本次核对结果。
          if (newer(scope.target, page.revision)) {
            this.restrict(page.records)
            const verified = new Set(this.view.pending.map((row) => row.body.approvalId))
            const seen = new Set(page.records.map((row) => row.body.approvalId))
            const pendingPreview = new Map<string, ApprovalRow>()
            // 消失只说明需要核对，不能自行推断答复结果或释放本页的在途操作。
            for (const row of this.view.pending) {
              const id = row.body.approvalId
              if (!seen.has(id) || this.view.pendingPreview.has(id)) pendingPreview.set(id, row)
            }
            for (const row of page.records) {
              const id = row.body.approvalId
              if (!this.view.pendingRevision || !verified.has(id)) pendingPreview.set(id, row)
            }
            this.publish({ pendingPreview })
            continue
          }
          this.cards(page.records, page.records)
          this.publish({
            pendingRead,
            pendingRevision: page.revision,
            pendingError: undefined,
            pendingPreview: new Map(),
          })
          if (!scope.recheck) return
        }
      } catch (cause) {
        this.fail(scope, cause, (pendingError) =>
          this.publish({ pendingError, pendingRevision: undefined, pendingPreview: new Map() }),
        )
      } finally {
        delete scope.pending
      }
    })()
    return scope.pending
  }

  private observe(scope: Scope) {
    if (!newer(scope.pages.seen, scope.target)) return
    scope.target = scope.pages.seen
    void this.sync(scope)
    void this.pending(scope)
  }

  private async bootstrap(scope: Scope) {
    const pages: HistoryPage[] = []
    // 断线前已翻过旧页时，一直核对到原窗口。不能用第一张新页截掉上翻内容。
    const restore = async (head: HistoryPage, goal?: string) => {
      pages.push(head)
      let { first, hasBefore: more } = head.page
      while (goal && more && first && newer(first, goal)) {
        const page = await scope.pages.main({ before: first })
        pages.push(page)
        first = page.page.first
        more = page.page.hasBefore
      }
      return first ? { first, more } : undefined
    }
    const head = await scope.pages.main()
    let primary = await restore(head, this.primary?.first)
    let anchor: Anchor | undefined
    if (this.anchor && primary) {
      // 独立恢复页外定位的小窗口，不能为它读取中间整个会话。
      const index = pages.length
      const context = await scope.pages.main({ around: this.anchor.last })
      const boundary = await restore(context, this.anchor.first)
      check(boundary && context.page.last)
      if (newer(primary.first, context.page.last)) {
        const retained = pages.slice(0, index).flatMap((p) => [...p.records, ...p.segments])
        anchor = {
          ...boundary,
          last: context.page.last,
          temporary: temporaryRows(pages.slice(index), retained),
        }
      } else if (newer(primary.first, boundary.first)) primary = boundary
    }
    if (this.scope !== scope) return
    this.primary = primary
    this.anchor = anchor
    this.view = {
      ...this.view,
      records: [],
      turns: new Map(),
      gapBefore: anchor ? primary?.first : undefined,
      hasMore: primary?.more ?? false,
    }
    this.merge(
      pages.flatMap((page) => [...page.records, ...page.segments, ...page.turns]),
      true,
    )
    this.pruneMembers(scope)
    this.publish({ confirmed: head.revision, loading: false })
    for (const id of this.view.members.keys()) void this.members(id, 'refresh')
    this.observe(scope)
  }

  private sync(scope: Scope, force = false) {
    if (scope.sync) {
      if (force) scope.force = true
      return scope.sync
    }
    scope.sync = (async () => {
      this.publish({ refreshing: true, error: undefined })
      try {
        if (!this.view.confirmed) await this.bootstrap(scope)
        while (
          this.scope === scope &&
          (force || scope.force || newer(scope.target, this.view.confirmed!))
        ) {
          force = false
          scope.force = false
          const { changes, upper } = await scope.pages.changes(this.view.confirmed!)
          if (this.scope !== scope) return
          const refresh = this.merge(changes)
          this.publish({ confirmed: upper })
          for (const id of refresh) void this.members(id, 'refresh')
          this.observe(scope)
        }
        if (this.scope === scope) this.publish({ refreshing: false })
      } catch (cause) {
        this.fail(scope, cause, (error) =>
          this.publish({ error, loading: false, refreshing: false }),
        )
      } finally {
        delete scope.sync
      }
    })()
    return scope.sync
  }

  private async refresh() {
    const scope = this.scope
    if (!scope) return
    const previous = this.view.session
    const current = api
      .request<Session>('GET', this.path, undefined, { signal: scope.pages.signal })
      .then((session) => {
        if (this.scope === scope && previous === this.view.session && session.id === this.id)
          this.accept(session)
      })
      .catch((cause) => this.fail(scope, cause, (error) => this.publish({ error })))
    await Promise.all([current, this.pending(scope, true), this.sync(scope, true)])
  }

  private async older(around?: string) {
    const scope = this.scope
    if (
      !scope ||
      this.view.loadingOlder ||
      !this.primary ||
      !this.view.confirmed ||
      (!around && !this.primary.more)
    )
      return
    const position = around ? { around } : { before: this.primary.first }
    this.publish({ loadingOlder: true, olderError: undefined })
    try {
      let result: HistoryPage
      for (;;) {
        result = await scope.pages.main(position)
        if (this.scope !== scope) return
        // 正在上翻时已有变化通过。只对落入返回范围内的旧页重读，不重启变化补齐。
        const stale = [...result.records, ...result.segments].some((row) =>
          newer(this.floors.get(row.recordId) ?? '0', row.revision),
        )
        if (!stale) break
        check(newer(this.view.confirmed!, result.revision))
      }
      const { first, last, hasBefore: more } = result.page
      check(first && last)
      if (around && newer(this.primary.first, last)) {
        const old = this.anchor?.temporary
        const records = old
          ? this.view.records.filter((r) => !old.has(r.recordId))
          : this.view.records
        this.view = { ...this.view, records }
        this.anchor = { first, last, more, temporary: temporaryRows([result], records) }
      } else {
        this.primary = { first, more }
        if (this.anchor)
          for (const row of [...result.records, ...result.segments])
            this.anchor.temporary.delete(row.recordId)
        if (this.anchor && !newer(first, this.anchor.last)) {
          if (newer(first, this.anchor.first)) this.primary = this.anchor
          this.anchor = undefined
        }
      }
      const changed = this.merge([...result.records, ...result.segments, ...result.turns], true)
      this.pruneMembers(scope)
      this.publish({
        loadingOlder: false,
        gapBefore: this.anchor ? this.primary.first : undefined,
        hasMore: this.primary.more,
      })
      for (const id of changed) void this.members(id, 'refresh')
      this.observe(scope)
    } catch (cause) {
      this.fail(scope, cause, (olderError) => this.publish({ loadingOlder: false, olderError }))
    }
  }

  private pruneMembers(scope: Scope) {
    if (!this.view.members.size) return
    const keep = new Set(
      this.view.records.filter((r) => r.kind === 'segment').map((r) => r.recordId),
    )
    const members = new Map(this.view.members)
    for (const id of members.keys()) {
      if (keep.has(id)) continue
      members.delete(id)
      scope.jobs.delete(id)
    }
    this.view = { ...this.view, members }
  }

  private setMembers(id: string, window: MemberWindow) {
    this.publish({ members: new Map(this.view.members).set(id, window) })
  }

  private async members(id: string, move?: Move): Promise<void> {
    const scope = this.scope
    if (!scope || !decimal(id) || !this.view.confirmed) return
    const running = scope.jobs.get(id)
    if (running) {
      if (typeof move === 'object') running.seeking = true
      await running.task
      if (this.scope === scope && typeof move === 'object') return this.members(id, move)
      return
    }
    const segment = () =>
      this.view.records.find((row) => row.kind === 'segment' && row.recordId === id)
    if (!segment()) return
    let old = this.view.members.get(id) ?? {
      records: [],
      hasBefore: false,
      hasAfter: false,
      revision: undefined,
      error: undefined,
      loading: false,
    }
    if (!move && old.revision && !old.error) return
    // 定位窗口可能先离开再回来。同代同段的上次请求也不得覆盖或删除新窗口。
    const job = { task: Promise.resolve(), seeking: false }
    const currentJob = (): boolean => this.scope === scope && scope.jobs.get(id) === job
    job.task = (async () => {
      let follow = false
      this.setMembers(id, { ...old, loading: true, error: undefined })
      try {
        for (;;) {
          const floor = scope.pages.seen
          const {
            segment: summary,
            snapshot,
            ...next
          } = await scope.pages.members(id, old, move ?? 'refresh')
          if (!currentJob()) return
          const current = segment()
          if (!current) return
          check(summary.turnId === current.turnId)
          const checking = newer(current.revision, summary.revision)
          const cards = next.records.filter((row) => row.kind === 'approval')
          if (checking) check(newer(current.revision, floor))
          else this.merge([summary])
          // 主表可能也没追上推送。多页读取以首个快照为准，不能凭后页的新版本解锁旧卡。
          if (checking || newer(scope.pages.seen, snapshot)) this.restrict(cards)
          else if (cards.length) this.cards(cards)
          next.records = next.records.map((row) =>
            row.kind === 'approval' ? (this.view.cards.get(row.body.approvalId) ?? row) : row,
          )
          old = { ...next, revision: summary.revision, loading: checking, error: undefined }
          this.setMembers(id, old)
          if (checking) {
            // 先展示完整读回的窗口，继续追赶主表。未核对完的页不能启用详情、
            // 改写统计或解除审批占用，下一轮仍须覆盖这次已经展示的范围。
            // 下一次读取优先响应定位。核对位置只需稳定编号，操作仍要等到追上当前版本。
            if (job.seeking) return
            if (typeof move === 'object') {
              follow = true
              return
            }
            move = 'refresh'
            continue
          }
          this.observe(scope)
          return
        }
      } catch (cause) {
        if (!currentJob()) return
        this.fail(scope, cause, (error) =>
          this.setMembers(id, { ...this.view.members.get(id)!, loading: false, error }),
        )
      } finally {
        if (currentJob()) {
          scope.jobs.delete(id)
          if (follow) void this.members(id, 'refresh')
        }
      }
    })()
    scope.jobs.set(id, job)
    return job.task
  }

  private async locate(recordId: string, segmentId?: string) {
    const scope = this.scope
    const target = segmentId ?? recordId
    if (!scope || !decimal(recordId) || !decimal(target)) return
    if (!this.view.records.some((r) => r.recordId === target)) await this.older(target)
    if (
      this.scope !== scope ||
      !segmentId ||
      this.view.members.get(segmentId)?.records.some((r) => r.recordId === recordId)
    )
      return
    await this.members(segmentId, { around: recordId })
  }
}
