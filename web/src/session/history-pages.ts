import type {
  ApprovalRow,
  ChangeCursor,
  ChangesPage,
  HistoryPage,
  PageWindow,
  PendingPage,
  SegmentMember,
  SegmentPage,
  TimelineChange,
} from '@nerveagents/protocol'
import { api, ApiError } from '../api/client.js'
import { isHistoryVersion } from '../api/ws.js'

export const newer = (a: string, b: string) => BigInt(a) > BigInt(b)
export const compare = (a: { recordId: string }, b: { recordId: string }) =>
  Number(BigInt(a.recordId) - BigInt(b.recordId))
export function check(valid: unknown): asserts valid {
  if (!valid) throw new ApiError('internal')
}
export class HistoryMismatch extends Error {}
export class Invalidated extends Error {}

export function decimal(id: unknown): id is string {
  return (
    typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
  )
}

interface Position {
  before?: string
  after?: string
  around?: string
}

interface Round {
  after: string
  upper: string
  next: ChangeCursor
  changes: TimelineChange[]
}
type WindowPage = HistoryPage | SegmentPage | PendingPage
export type Range = Pick<PageWindow, 'hasBefore' | 'hasAfter'> & { records: SegmentMember[] }
export type Move = 'before' | 'after' | 'refresh' | { around: string }

function checkRow(row: TimelineChange | SegmentMember, revision: string) {
  check(typeof row.turnId === 'string' && row.turnId)
  check((row.revision === '0' || decimal(row.revision)) && !newer(row.revision, revision))
  if (row.kind !== 'turn') check(decimal(row.recordId))
}
function checkWindow(page: WindowPage, pos: Position) {
  const {
    records,
    page: { first, last, hasBefore, hasAfter },
  } = page
  check(typeof hasBefore === 'boolean' && typeof hasAfter === 'boolean')
  check(first === records[0]?.recordId && last === records.at(-1)?.recordId)
  if (pos.around) check(records.some((r) => r.recordId === pos.around))
  if ((hasBefore && !pos.after) || (hasAfter && !pos.before)) check(records.length)
  let previous = pos.after
  for (const row of records) {
    checkRow(row, page.revision)
    if (previous) check(newer(row.recordId, previous))
    if (pos.before) check(newer(pos.before, row.recordId))
    previous = row.recordId
  }
}

function cursor(row: TimelineChange): ChangeCursor {
  const { revision, kind } = row
  return row.kind === 'turn'
    ? { revision, kind, turnId: row.turnId }
    : { revision, kind, recordId: row.recordId }
}
// 与中心的 (revision, kind, id, turnId) 一致，不能把同一事务的多项变化当成一项。
function advances(prev: ChangeCursor, next: ChangeCursor) {
  if (next.revision !== prev.revision) return newer(next.revision, prev.revision)
  if (next.kind !== prev.kind) return next.kind > prev.kind
  return next.kind === 'turn' ? next.turnId! > prev.turnId! : newer(next.recordId!, prev.recordId!)
}

// 每次订阅使用全新的请求上下文。断开后即使旧 HTTP 已经收到正文，调用者仍需在发布前核对 signal。
export class HistoryPages {
  readonly controller = new AbortController()
  readonly signal = this.controller.signal
  private round: Round | undefined
  constructor(
    readonly path: string,
    readonly epoch: string,
    public seen: string,
  ) {}

  private async read<T extends WindowPage | ChangesPage>(
    path: string,
    query: Position & { upper?: string; next?: ChangeCursor },
  ): Promise<T> {
    const params = new URLSearchParams({ view: '2', epoch: this.epoch })
    for (const [name, value] of Object.entries(query))
      params.set(name, typeof value === 'string' ? value : JSON.stringify(value))
    const floor = this.seen
    const result = await api.request<T>('GET', this.path + path + '?' + params, undefined, {
      signal: this.signal,
    })
    this.signal.throwIfAborted()
    if (!isHistoryVersion(result)) throw new HistoryMismatch()
    // 比请求发出时已知的中心快照还早才算回退。仅仅迟到的页交给原窗口单独补读。
    if (result.epoch !== this.epoch || newer(floor, result.revision)) throw new Invalidated()
    if (newer(result.revision, this.seen)) this.seen = result.revision
    return result
  }

  async main(pos: Position = {}) {
    const result = await this.read<HistoryPage>('/records', pos)
    checkWindow(result, pos)
    for (const row of [...result.segments, ...result.turns]) checkRow(row, result.revision)
    return result
  }

  async pending() {
    const records: ApprovalRow[] = []
    let first: string | undefined
    let pos: Position = {}
    for (;;) {
      const result = await this.read<PendingPage>('/approvals/pending', pos)
      checkWindow(result, pos)
      first ??= result.revision
      for (const row of result.records) {
        check(row.kind === 'approval' && row.body.state.status === 'pending')
        records.push(row)
      }
      if (!result.page.hasAfter) return { records, revision: first }
      pos = { after: result.page.last! }
    }
  }

  private async page(id: string, pos: Position) {
    const result = await this.read<SegmentPage>('/segments/' + id + '/records', pos)
    checkWindow(result, pos)
    const { segment } = result
    check(result.records.length)
    checkRow(segment, result.revision)
    check(segment.recordId === id && segment.kind === 'segment')
    check(
      result.records.every(
        (r) =>
          r.segmentId === id && r.turnId === segment.turnId && !newer(r.revision, segment.revision),
      ),
    )
    return result
  }

  // 先取原先可见的范围。卡片正文增长时可能要读多页才能到达原来的末尾。
  // 原窗口已经到底时继续读到刷新时的最后一行，避免漏掉开放段中新追加的调用。
  async members(id: string, old: Range & { revision: string | undefined }, move: Move) {
    const first = old.records[0]?.recordId,
      last = old.records.at(-1)?.recordId
    if (typeof move === 'object') {
      const result = await this.page(id, move)
      return {
        ...result.page,
        records: result.records,
        segment: result.segment,
        snapshot: result.revision,
      }
    }
    // 普通翻页只读相邻一页。版本改变才需要重建原窗口，避免长段每多翻一页都从头读。
    if (move === 'after' && last && old.hasAfter) {
      const next = await this.page(id, { after: last })
      if (next.segment.revision === old.revision)
        return {
          segment: next.segment,
          snapshot: next.revision,
          records: [...old.records, ...next.records],
          hasBefore: old.hasBefore,
          hasAfter: next.page.hasAfter,
        }
    }
    if (move === 'before' && first && old.hasBefore) {
      const next = await this.page(id, { before: first })
      if (next.segment.revision === old.revision)
        return {
          segment: next.segment,
          snapshot: next.revision,
          records: [...next.records, ...old.records],
          hasBefore: next.page.hasBefore,
          hasAfter: old.hasAfter,
        }
    }
    const start = move === 'before' || old.hasBefore ? first : undefined
    const head = await this.page(id, start ? { around: start } : {})
    const from =
      move === 'before' || !start ? 0 : head.records.findIndex((r) => r.recordId === start)
    const records = head.records.slice(from)
    const hasBefore = head.page.hasBefore || from > 0
    let tail = head
    const target = !last ? head.page.last! : old.hasAfter ? last : head.segment.body.lastRecordId
    while (tail.page.hasAfter && newer(target, tail.page.last!)) {
      tail = await this.page(id, { after: tail.page.last! })
      records.push(...tail.records)
    }
    check(!newer(target, tail.page.last!))
    let hasAfter = tail.page.hasAfter
    if (last && old.hasAfter) {
      const keep = records.findIndex((r) => r.recordId === last)
      check(keep >= 0)
      hasAfter = hasAfter || keep + 1 < records.length
      records.length = keep + 1
    }
    if (move === 'after' && last && hasAfter) {
      tail = await this.page(id, { after: last })
      records.push(...tail.records)
      hasAfter = tail.page.hasAfter
    }
    if (move === 'before' && first && hasBefore && records[0]?.recordId === first) {
      const earlier = await this.page(id, { before: first })
      records.unshift(...earlier.records)
      return {
        segment: head.segment,
        snapshot: head.revision,
        records,
        hasBefore: earlier.page.hasBefore,
        hasAfter,
      }
    }
    return { segment: head.segment, snapshot: head.revision, records, hasBefore, hasAfter }
  }

  // 失败重试仍用同一上界及完整游标。保留已读页，但不提前发布或确认。
  async changes(after: string) {
    for (;;) {
      const round: Round | undefined = this.round
      const result: ChangesPage = await this.read<ChangesPage>(
        '/timeline/changes',
        round ? { after, upper: round.upper, next: round.next } : { after },
      )
      const { upper, next } = result
      check(
        (upper === '0' || decimal(upper)) && !newer(upper, result.revision) && !newer(after, upper),
      )
      check(round ? round.after === after && round.upper === upper : upper === result.revision)
      let previous = round?.next
      for (const row of result.changes) {
        checkRow(row, upper)
        const to = cursor(row)
        check(newer(row.revision, after) && (!previous || advances(previous, to)))
        previous = to
      }
      const changes: TimelineChange[] = round?.changes ?? []
      if (!next) {
        this.round = undefined
        changes.push(...result.changes)
        return { changes, upper }
      }
      check(
        previous &&
          result.changes.length &&
          previous.revision === next.revision &&
          previous.kind === next.kind &&
          previous.recordId === next.recordId &&
          previous.turnId === next.turnId,
      )
      changes.push(...result.changes)
      this.round = { after, upper, next, changes }
    }
  }
}
