import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { CommandState, Session, OptionId, TimelineRecord } from '@nerveagents/protocol'
import { submit, type Action } from '../api/actions.js'
import { ApiError } from '../api/client.js'
import { unavailable } from '../components/OptionsBar.js'
import type { LiveSocket } from '../api/ws.js'

interface Context {
  session: Session
  socket: LiveSocket
  online: boolean
  refresh(): Promise<void>
  records: readonly TimelineRecord[]
  applyOptions(session: Session): boolean
}

interface Failure {
  id: string | number
  dismiss?(): void
  status: 'unknown' | 'undelivered'
  action: Action['kind']
  approval?: { id: number; title: string; approvalId: string }
  text?: string
  retry?(): void
  valid?(): boolean
}
interface Snapshot {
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

function pendingApproval(ctx: Context, approvalId: string) {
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
  private lifetime!: AbortController
  private connection = 0
  private revision = 0
  private answering = new Map<string, Action | 'confirmed'>()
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
      previous?.records !== ctx.records ||
      previous?.session.currentTurn?.id !== ctx.session.currentTurn?.id
    ) {
      for (const [id, state] of this.answering)
        if (state === 'confirmed' && !pendingApproval(ctx, id)) this.answering.delete(id)
      if (this.answering.size !== this.view.waiting.size)
        this.patch({ waiting: new Set(this.answering.keys()) })
    }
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

  private disconnect() {
    // 断线期间的指令不会重放。不能把旧等待带到新连接，也不能
    // 把断线后才到的 HTTP 回信当作新连接上一定还会推送的指令。
    this.connection++
    this.revision++
    this.previous?.finish(false)
    this.previous = undefined
    // 已确认送达的回答仍占用审批。其余指令断线后可能收不到结果，允许重新核对。
    for (const [id, state] of this.answering) if (state !== 'confirmed') this.answering.delete(id)
    this.stopping = undefined
    this.patch({ waiting: new Set(this.answering.keys()), cancelling: false })
  }
  current = () => this.view
  observe = (notify: () => void) => {
    this.notify = notify
    this.lifetime = new AbortController()
    const status = this.socket.onStatus(() => {
      if (this.socket.getStatus() !== 'online') this.disconnect()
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
    if (action.kind === 'answer_approval' && this.answering.get(action.approvalId) === action) {
      this.answering.delete(action.approvalId)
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
    if (
      state.status === 'done' &&
      action.kind === 'answer_approval' &&
      this.stillRelevant(action)
    ) {
      this.answering.set(action.approvalId, 'confirmed')
      this.patch({ waiting: new Set(this.answering.keys()) })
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
        const row = this.ctx.records.find(
          (r) => r.kind === 'approval' && r.body.approvalId === action.approvalId,
        )
        if (row?.kind === 'approval')
          failure.approval = { id: row.id, approvalId: action.approvalId, title: row.body.title }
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
    if (!this.notify || !this.ctx.online) return false
    this.requests++
    const { signal } = this.lifetime
    const { applyOptions, session } = this.ctx
    const connection = this.connection
    try {
      const reply = await submit(this.id, action, signal)
      if (signal.aborted) return false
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
          // 两次请求都没有回信，既不能按未送达重发，也不能把可能仅存的原文清掉。
          // 本地编号与中心字符串编号分开，用户核对后可以逐条收起。
          const id = ++this.localId
          const notice: Failure = {
            id,
            status: 'unknown',
            action: 'prompt',
            text: action.text,
            dismiss: () =>
              this.patch({ failures: this.view.failures.filter((row) => row.id !== id) }),
          }
          this.patch({
            failures: [...this.view.failures.filter((row) => row.id !== retryId), notice],
            ...(!retryId && this.view.draft === action.text && { draft: '' }),
          })
        } else {
          if (reason.code === 'command_result_unknown') this.forgetRetry(retryId)
          this.patch({ error: reason })
        }
        void this.ctx.refresh()
      }
      return false
    } finally {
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
    if (!this.ctx.online || !this.notify) return
    this.dismiss()
    switch (action.kind) {
      case 'set_option': {
        if (this.changing || this.view.sending) return
        this.agreed = undefined
        this.patch({ changing: action.option })
        const result = this.afterChanges(action)
        this.changing = result
        void result.then(() => {
          this.changing = undefined
          this.patch({ changing: undefined })
        })
        break
      }
      case 'prompt': {
        if (this.view.sending || !action.text.trim()) return
        this.patch({ sending: true })
        void this.afterChanges(action, retryId).then((accepted) => {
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
        if (this.view.waiting.has(action.approvalId)) return
        this.patch({
          failures: this.view.failures.filter((f) => f.approval?.approvalId !== action.approvalId),
        })
        this.answering.set(action.approvalId, action)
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
  answer = (approvalId: string, optionId: string) =>
    this.begin({ kind: 'answer_approval', approvalId, optionId })
  choose = (option: OptionId, value: string) => this.begin({ kind: 'set_option', option, value })
}

export function useActions(context: Context) {
  const actions = useMemo(
    () => new Actions(context.session.id, context.socket),
    [context.session.id, context.socket],
  )
  useLayoutEffect(() => actions.update(context))
  const snapshot = useSyncExternalStore(actions.observe, actions.current)
  return {
    ...snapshot,
    setDraft: actions.setDraft,
    dismiss: actions.dismiss,
    send: actions.send,
    cancel: actions.cancel,
    choose: actions.choose,
    answer: actions.answer,
  }
}
