import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { CommandState, Session, OptionId, TimelineRecord } from '@nerveagents/protocol'
import { submit, type Action } from '../api/actions.js'
import { ApiError } from '../api/client.js'
import { unavailable } from '../components/OptionsBar.js'
import type { LiveSocket } from '../api/ws.js'
import { decimal, newer } from './history-pages.js'
import type { HistoryView } from './history.js'

type ActionHistory = Pick<
  HistoryView,
  | 'epoch'
  | 'generation'
  | 'subscribed'
  | 'mismatch'
  | 'pendingRevision'
  | 'pendingPreview'
  | 'currentPendingIssued'
  | 'pendingRead'
  | 'cards'
  | 'pending'
>

type Context = {
  session: Session
  socket: LiveSocket
  online: boolean
  refresh(): Promise<void>
  applyOptions(session: Session): boolean
} & (
  | { history: ActionHistory; records?: never }
  | { history?: never; records: readonly TimelineRecord[] }
)

interface Answer {
  action: Extract<Action, { kind: 'answer_approval' }>
  confirmed?: boolean
  claimedRevision?: string
  failed?: boolean
  rereadAfter?: number
}

interface Failure {
  id: string | number
  dismiss?(): void
  status: 'unknown' | 'undelivered'
  action: Action['kind']
  approval?: { id: number | string; title: string; approvalId: string }
  text?: string
  retry?(): void
  valid?(): boolean
}
interface Snapshot {
  invalidatedGeneration?: number
  draft: string
  error: ApiError | undefined
  changing: OptionId | undefined
  sending: boolean
  cancelling: boolean
  waiting: ReadonlySet<string>
  failures: Failure[]
}
function problem(error: unknown) {
  return error instanceof ApiError ? error : new ApiError('internal')
}

function mode(session: Session) {
  return session.chosenOptions.mode ?? session.options?.mode?.current
}

function ready(ctx: Context, snapshot: Snapshot) {
  const h = ctx.history
  return (
    ctx.online &&
    (!h ||
      (h.generation !== snapshot.invalidatedGeneration &&
        h.subscribed &&
        !h.mismatch &&
        !!h.epoch &&
        ctx.socket.getStatus() === 'online'))
  )
}

function canAnswer(ctx: Context, snapshot: Snapshot, id: string) {
  if (!ready(ctx, snapshot) || snapshot.waiting.has(id)) return false
  const h = ctx.history
  if (!h) return true
  const row = h.cards.get(id)
  return (
    !!row &&
    !!h.pendingRevision &&
    !h.pendingPreview.has(id) &&
    new Set(row.body.options.map((o) => o.optionId)).size === row.body.options.length &&
    !row.answerCommandId &&
    row.body.state.status === 'pending' &&
    row.turnId === ctx.session.currentTurn?.id &&
    h.pending.some((card) => card.body.approvalId === id && card.recordId === row.recordId)
  )
}

function pendingApproval(ctx: Context, approvalId: string) {
  if (ctx.history) {
    const row = ctx.history.cards.get(approvalId)
    return (
      !!row &&
      row.turnId === ctx.session.currentTurn?.id &&
      row.body.state.status === 'pending' &&
      (!ctx.history.pendingRevision ||
        ctx.history.pending.some((card) => card.body.approvalId === approvalId))
    )
  }
  return ctx.records.some(
    (row) =>
      row.kind === 'approval' &&
      row.turnId === ctx.session.currentTurn?.id &&
      row.body.approvalId === approvalId &&
      row.body.state.status === 'pending',
  )
}

// 同一个页面才能把应答和自己的操作对应起来。换页就丢弃，包括草稿和未送达的正文。
class Actions {
  private notify: (() => void) | undefined
  private view: Snapshot = {
    draft: '',
    error: undefined,
    changing: undefined,
    sending: false,
    cancelling: false,
    waiting: new Set(),
    failures: [],
  }
  private requests = 0
  private localId = 0
  private sending: { text: string; retryId: string | undefined } | undefined
  private lifetime!: AbortController
  private connection = 0
  private revision = 0
  private answering = new Map<string, Answer>()
  private stopping: Action | undefined
  private early = new Map<string, CommandState>()
  private tracked = new Map<string, Action>()
  private agreed: Session | undefined
  private changing: Promise<boolean> | undefined
  private previous:
    { id: string; ready: Promise<boolean>; finish: (ok: boolean) => void } | undefined
  private ctx!: Context
  constructor(
    private readonly id: string,
    private readonly socket: LiveSocket,
  ) {}
  update(ctx: Context) {
    const previous = this.ctx
    this.ctx = ctx
    if (previous?.online && !ctx.online) this.revision++
    if (
      previous?.history &&
      (previous.history.generation !== ctx.history?.generation ||
        previous.history.epoch !== ctx.history?.epoch)
    )
      this.disconnect()
    this.reconcileAnswers()
    if (this.stopping?.kind === 'cancel' && this.stopping.turnId !== ctx.session.currentTurn?.id)
      this.release(this.stopping)
    // 另一页已经回答了审批，或者这个回合已经结束，就不能再操作它。
    const failures = this.view.failures.filter((row) => {
      if (!row.valid || row.valid()) return true
      if (typeof row.id === 'string') this.tracked.delete(row.id)
      return false
    })
    if (failures.length !== this.view.failures.length) this.patch({ failures })
  }

  private reconcileAnswers() {
    const h = this.ctx.history
    for (const [id, attempt] of this.answering) {
      if (!pendingApproval(this.ctx, id)) {
        if (h || attempt.confirmed) this.release(attempt.action)
        continue
      }
      if (!h || !h.pendingRevision || attempt.confirmed) continue
      const row = h.cards.get(id)!
      if (row.answerCommandId) continue
      // 只看原卡自身的修订。其他行使页面版本变大，不能作为这次占用已释放的证据。
      if (attempt.failed && attempt.claimedRevision && newer(row.revision, attempt.claimedRevision))
        this.release(attempt.action)
      // 没有 HTTP 答复时，等待失败之后才发起的完整待办重读。
      if (attempt.rereadAfter !== undefined && h.pendingRead > attempt.rereadAfter)
        this.release(attempt.action)
    }
  }

  // 与中心字符串编号分开。用户可以继续编辑草稿，确认发送结果后逐条收起。
  private retained(text: string, status: Failure['status'] = 'unknown'): Failure {
    const id = ++this.localId
    return {
      id,
      text,
      status,
      action: 'prompt',
      dismiss: () => this.patch({ failures: this.view.failures.filter((row) => row.id !== id) }),
    }
  }

  private disconnect() {
    // 断线期间的指令不会重放。不能把旧等待带到新连接，也不能
    // 把断线后才到的 HTTP 回信当作新连接上一定还会推送的指令。
    this.connection++
    this.revision++
    this.previous?.finish(false)
    this.previous = undefined
    if (this.ctx.history) {
      // 新订阅按整份待办恢复。即使数据代号没变，旧 HTTP 也不能写回或重试。
      this.lifetime?.abort()
      if (this.notify) this.lifetime = new AbortController()
      this.tracked.clear()
      this.early.clear()
      this.answering.clear()
      this.changing = undefined
      this.agreed = undefined
      // 原指令不再关联新连接，仍保留核对所需的原文。手动重发在途时结果也变成未知。
      const failures = this.view.failures.flatMap((f) => {
        if (f.action !== 'prompt' || f.id === this.sending?.retryId || !f.text) return []
        return [typeof f.id === 'number' ? f : this.retained(f.text, f.status)]
      })
      if (this.sending) failures.push(this.retained(this.sending.text))
      this.sending = undefined
      this.patch({ sending: false, changing: undefined, error: undefined, failures })
    } else {
      for (const [id, state] of this.answering) if (!state.confirmed) this.answering.delete(id)
    }
    this.stopping = undefined
    this.patch({ waiting: new Set(this.answering.keys()), cancelling: false })
  }
  current = () => this.view
  observe = (notify: () => void) => {
    this.notify = notify
    this.lifetime = new AbortController()
    const status = this.socket.onStatus(() => {
      if (this.socket.getStatus() !== 'online') {
        if (this.ctx.history) this.patch({ invalidatedGeneration: this.ctx.history.generation })
        this.disconnect()
      }
    })
    const stop = this.socket.listen((event) => {
      if (event.type !== 'command' || event.command.sessionId !== this.id) return
      const state = event.command
      if (state.status === 'pending') return
      if (this.tracked.has(state.id)) this.receive(state)
      else if (this.requests) {
        // 中心提交后才回 HTTP。推送可能先到，只暂存等待这批回信的指令。
        const old = this.early.get(state.id)
        if (!old || old.status === 'unknown' || old.status === 'sent')
          this.early.set(state.id, state)
      }
    })
    return () => {
      status()
      stop()
      this.notify = undefined
      // 已经送到中心的操作仍由中心执行。离开页面后不能再用新的 Cookie 自动重试。
      this.lifetime.abort()
      this.disconnect()
    }
  }
  private patch(next: Partial<Snapshot>) {
    this.view = { ...this.view, ...next }
    this.notify?.()
  }
  setDraft = (draft: string) => this.patch({ draft })
  dismiss = () => this.patch({ error: undefined })

  private release(action: Action) {
    if (
      action.kind === 'answer_approval' &&
      this.answering.get(action.approvalId)?.action === action
    ) {
      this.answering.delete(action.approvalId)
      if (this.ctx.history) {
        for (const [key, entry] of this.tracked) if (entry === action) this.tracked.delete(key)
      }
      this.patch({ waiting: new Set(this.answering.keys()) })
    } else if (action.kind === 'cancel' && this.stopping === action) {
      this.stopping = undefined
      this.patch({ cancelling: false })
    }
  }

  private stillRelevant(action: Action) {
    if (action.kind === 'cancel') return action.turnId === this.ctx.session.currentTurn?.id
    if (action.kind === 'answer_approval') return pendingApproval(this.ctx, action.approvalId)
    return true
  }

  private receive(state: CommandState) {
    const action = this.tracked.get(state.id)
    if (!action || action.kind !== state.kind) return
    const failures = this.view.failures.filter((item) => item.id !== state.id)
    // 机器重连时 unknown 可以回到 sent。两者都不是最终结果。
    if (state.status === 'unknown' || state.status === 'sent') {
      if (state.status === 'unknown') {
        // 断线期间可能收不到最终结果。审批已回答或回合已结束，就不再警告。
        if (this.stillRelevant(action))
          failures.push({
            id: state.id,
            status: 'unknown',
            action: action.kind,
            ...(action.kind === 'prompt' && { text: action.text }),
            valid: () => this.stillRelevant(action),
          })
        else this.tracked.delete(state.id)
      }
      this.patch({ failures })
      if (state.status === 'unknown') void this.ctx.refresh()
      return
    }
    this.tracked.delete(state.id)
    // 指令结果和审批记录分别到达。中心收到 done 后不会释放这条审批，不能再让人回答。
    if (action.kind === 'answer_approval' && this.stillRelevant(action)) {
      const answer = this.answering.get(action.approvalId)
      if (!answer || answer.action !== action) return
      if (state.status === 'done') answer.confirmed = true
      else if (this.ctx.history) {
        answer.failed = true
        this.reconcileAnswers()
      } else this.release(action)
    } else this.release(action)
    if (state.status === 'undelivered' && this.stillRelevant(action)) {
      const failure: Failure = {
        id: state.id,
        status: 'undelivered',
        action: action.kind,
        valid: () => this.stillRelevant(action),
      }
      if (action.kind === 'answer_approval') {
        // 不能把“允许”和“拒绝”都变成“重新发送”。回原卡片重新核对后选择。
        const row =
          this.ctx.history?.cards.get(action.approvalId) ??
          this.ctx.records?.find(
            (r) => r.kind === 'approval' && r.body.approvalId === action.approvalId,
          )
        if (row?.kind === 'approval')
          failure.approval = {
            id: 'recordId' in row ? row.recordId : row.id,
            approvalId: action.approvalId,
            title: row.body.title,
          }
      } else {
        if (action.kind === 'prompt') failure.text = action.text
        failure.retry = () => this.retry(state.id, action)
      }
      failures.push(failure)
    }
    this.patch({ failures })
    if (this.previous?.id === state.id) {
      this.previous.finish(state.status === 'done')
      this.previous = undefined
    }
    if (state.status === 'failed') {
      this.patch({ error: new ApiError(state.error?.code ?? 'internal', 409, state.error?.option) })
    }
    if (state.status !== 'done') void this.ctx.refresh()
  }
  private retry(id: string, action: Action) {
    if (
      !this.view.failures.some((row) => row.id === id && row.retry) ||
      !this.stillRelevant(action)
    )
      return
    if (action.kind === 'prompt' && (this.ctx.session.currentTurn || this.changing)) return
    // 手动重发只沿用原文，选项以这次点击时为准。
    this.begin(
      action.kind === 'prompt'
        ? { ...action, expectedOptions: this.ctx.session.chosenOptions }
        : action,
      id,
    )
  }
  private forgetRetry(id: string | undefined) {
    if (id) this.patch({ failures: this.view.failures.filter((row) => row.id !== id) })
  }
  private rejectChange(option: OptionId = 'mode') {
    this.patch({ error: new ApiError('option_invalid', 409, option) })
    return false
  }
  private async post(action: Action, retryId?: string) {
    if (!this.notify || !ready(this.ctx, this.view)) return false
    this.requests++
    const { signal } = this.lifetime
    const { applyOptions, session, history } = this.ctx
    const connection = this.connection
    if (history && action.kind === 'prompt') this.sending = { text: action.text, retryId }
    try {
      const reply = await submit(
        this.id,
        action,
        signal,
        history?.epoch ? { epoch: history.epoch, turnId: session.currentTurn?.id } : undefined,
      )
      if (signal.aborted) return false
      if (history && action.kind === 'answer_approval') {
        if (
          !reply ||
          !('claimedRevision' in reply) ||
          reply.epoch !== history.epoch ||
          reply.view !== 2 ||
          !decimal(reply.claimedRevision) ||
          !newer(reply.claimedRevision, history.cards.get(action.approvalId)!.revision) ||
          typeof reply.commandId !== 'string' ||
          !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(reply.commandId)
        ) {
          this.socket.mismatch?.()
          return false
        }
        const attempt = this.answering.get(action.approvalId)
        if (attempt?.action !== action) return false
        attempt.claimedRevision = reply.claimedRevision
      }
      this.forgetRetry(retryId)
      const interrupted = this.connection !== connection
      if ('commandId' in reply) {
        const id = reply.commandId
        this.tracked.set(id, action)
        if (interrupted) void this.ctx.refresh()
        else if (action.kind === 'prompt') {
          // 首条消息的结果带原生会话编号，有时比回合结束稍晚。
          let finish!: (ok: boolean) => void
          const ready = new Promise<boolean>((resolve) => {
            finish = resolve
          })
          this.previous = { id, ready, finish }
        }
        const earlier = this.early.get(id)
        if (earlier) this.receive(earlier)
      } else if (action.kind === 'set_option') {
        // HTTP 返回的是读回时的整份会话，可能已经包含另一个页面的改动。
        if (interrupted) {
          void this.ctx.refresh()
          return this.rejectChange()
        }
        const expected = action.option === 'mode' ? action.value : mode(session)
        const confirmed = applyOptions(reply)
        if ((action.option === 'mode' || this.view.sending) && expected !== mode(reply))
          return this.rejectChange()
        const actual = reply.chosenOptions[action.option] ?? reply.options?.[action.option]?.current
        if (!confirmed || actual !== action.value) return this.rejectChange(action.option)
        this.agreed = reply
      }
      return true
    } catch (error) {
      if (!signal.aborted) {
        const reason = problem(error)
        if (reason.code === 'command_result_unknown' && action.kind === 'prompt') {
          const notice = this.retained(action.text)
          this.patch({
            failures: [...this.view.failures.filter((row) => row.id !== retryId), notice],
            ...(!retryId && this.view.draft === action.text && { draft: '' }),
          })
        } else {
          if (reason.code === 'command_result_unknown') this.forgetRetry(retryId)
          this.patch({ error: reason })
        }
        if (history && action.kind === 'answer_approval') {
          const attempt = this.answering.get(action.approvalId)
          if (attempt?.action === action) {
            // 其他窗口可能很慢，独立等待办成功，不把整个历史刷新当作前提。
            attempt.rereadAfter = history.currentPendingIssued()
            void this.ctx.refresh()
            return true
          }
        } else void this.ctx.refresh()
      }
      return false
    } finally {
      if (action.kind === 'prompt' && this.connection === connection) this.sending = undefined
      if (--this.requests === 0) this.early.clear()
    }
  }

  private async afterChanges(action: Action, retryId?: string) {
    const revision = this.revision
    const expected = mode(this.ctx.session)
    const changingMode = this.view.changing === 'mode'
    const pending = this.changing
    if (pending && !(await pending)) return false
    if (this.previous && !(await this.previous.ready)) return false
    if (revision !== this.revision || (!pending && expected !== mode(this.ctx.session)))
      return this.rejectChange()
    if (action.kind === 'prompt' && this.ctx.session.currentTurn) {
      this.patch({ error: new ApiError('turn_in_progress', 409) })
      void this.ctx.refresh()
      return false
    }
    // 等待中的发送必须带上这次刚确认的选择。不能等 React 重新渲染，
    // 也不能用中途收到的另一页的选项代替本次确认。
    if (action.kind === 'prompt') {
      const selection = pending ? this.agreed : this.ctx.session
      if (!selection || (pending && !changingMode && expected !== mode(selection)))
        return this.rejectChange()
      // 等待选项或上一条指令时，可用列表都可能变化。没有主动改选时仍按点击时的选择提交。
      const { options, chosenOptions } = selection
      const invalid = options && unavailable(options, chosenOptions)
      if (invalid) return this.rejectChange(invalid)
      if (pending) return this.post({ ...action, expectedOptions: chosenOptions }, retryId)
    }
    return this.post(action, retryId)
  }
  private begin(action: Action, retryId?: string) {
    if (!ready(this.ctx, this.view) || !this.notify) return
    const connection = this.connection
    this.dismiss()
    switch (action.kind) {
      case 'set_option': {
        if (this.changing || this.view.sending) return
        this.agreed = undefined
        this.patch({ changing: action.option })
        const result = this.afterChanges(action)
        this.changing = result
        void result.then(() => {
          if (this.ctx.history && connection !== this.connection) return
          this.changing = undefined
          this.patch({ changing: undefined })
        })
        break
      }
      case 'prompt': {
        if (this.view.sending || !action.text.trim()) return
        this.patch({ sending: true })
        void this.afterChanges(action, retryId).then((accepted) => {
          if (this.ctx.history && connection !== this.connection) return
          if (!retryId && accepted && action.text === this.view.draft) this.patch({ draft: '' })
          this.patch({ sending: false })
        })
        break
      }
      case 'cancel': {
        if (this.view.cancelling) return
        this.stopping = action
        this.patch({ cancelling: true })
        void this.post(action, retryId).then((accepted) => {
          if (!accepted) this.release(action)
        })
        break
      }
      case 'answer_approval': {
        if (!canAnswer(this.ctx, this.view, action.approvalId)) return
        const card = this.ctx.history?.cards.get(action.approvalId)
        if (card && !card.body.options.some((option) => option.optionId === action.optionId)) return
        this.patch({
          failures: this.view.failures.filter((f) => f.approval?.approvalId !== action.approvalId),
        })
        this.answering.set(action.approvalId, { action })
        this.patch({ waiting: new Set(this.answering.keys()) })
        void this.post(action, retryId).then((accepted) => {
          if (!accepted) this.release(action)
        })
        break
      }
    }
  }
  send = () =>
    this.begin({
      kind: 'prompt',
      text: this.view.draft,
      expectedOptions: this.ctx.session.chosenOptions,
    })
  cancel = () => {
    const turn = this.ctx.session.currentTurn
    if (turn) this.begin({ kind: 'cancel', turnId: turn.id })
  }
  answer = (approvalId: string, optionId: string, source?: ActionHistory) => {
    if (
      source &&
      (source.generation !== this.ctx.history?.generation ||
        source.epoch !== this.ctx.history?.epoch)
    )
      return
    this.begin({ kind: 'answer_approval', approvalId, optionId })
  }
  choose = (option: OptionId, value: string) => this.begin({ kind: 'set_option', option, value })
}

export function useActions(context: Context) {
  const actions = useMemo(
    () => new Actions(context.session.id, context.socket),
    [context.session.id, context.socket],
  )
  useLayoutEffect(() => actions.update(context))
  const snapshot = useSyncExternalStore(actions.observe, actions.current)
  const waiting = new Set(snapshot.waiting)
  for (const card of context.history?.pending ?? []) {
    if (card.answerCommandId) waiting.add(card.body.approvalId)
  }
  return {
    ...snapshot,
    waiting: waiting as ReadonlySet<string>,
    canAnswer: (id: string) => canAnswer(context, snapshot, id),
    setDraft: actions.setDraft,
    dismiss: actions.dismiss,
    send: actions.send,
    cancel: actions.cancel,
    choose: actions.choose,
    answer: (id: string, choice: string) => actions.answer(id, choice, context.history),
  }
}
