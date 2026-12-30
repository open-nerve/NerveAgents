import type {
  ToolRef,
  ToolDetailResult,
  ToolReaderCapability,
  ToolScopeBody,
  ToolSummary,
  AgentKind,
  AgentStatus,
  ApprovalDetail,
  ApprovalOption,
  ChosenOptions,
  ErrorCode,
  OptionId,
  SessionOptions,
  Usage,
} from '@nerveagents/protocol'

/** 只有可持久化的概览与编号。执行实例跨阶段不变，重放时沿用已经核实的调用键。 */
export type ToolActivity = {
  type: 'activity'
  first: boolean
  executionId: string
  callKey: string
  summary: ToolSummary
  ref: ToolRef
  scope?: ToolScopeBody
  replayed?: true
  late?: true
  /** 收到互斥的结束证据，原回合可能漏记另一次执行。 */
  countUncertain?: true
}

export type ReadTarget = {
  /** 运行片段必须同时属于此执行实例。 */
  executionId?: string
  callKey: string
  phase: 'runtime' | 'history'
  /** 原调用的工作目录。只由本机核实，不从当前会话推断。 */
  cwd: string
}
export type ReadState = ReadTarget & {
  authorized(signal: AbortSignal): Promise<boolean>
}
export type ReadResult = Pick<ToolDetailResult, 'ok' | 'reason' | 'detail'>
export interface AgentDriver {
  toolReaders?(status: AgentStatus, signal: AbortSignal): Promise<readonly ToolReaderCapability[]>
  /** 最后一次同步复核，覆盖查完至真正发送之间的变动。 */
  checkToolDetail?(ref: ToolRef, state: ReadTarget): ReadResult['reason']
  readToolDetail?(
    ref: ToolRef,
    state: ReadState,
    deadline: number,
    signal: AbortSignal,
  ): Promise<ReadResult>
  /** 见 `AgentProfile` 里的同名字段 */
  readonly blockedCommands: readonly string[]
  detect(): Promise<AgentStatus>
  listOptions(cwd: string, signal?: AbortSignal): Promise<SessionOptions>
  open(input: {
    cwd: string
    nativeSessionId?: string
    options?: ChosenOptions
    replayHistory?: boolean
    /** 被拒绝的选项跳过，不让打开失败 */
    skipRefusedOptions?: boolean
    /** 中止后不再打开，收拾好进程，抛出它的 `reason`（要是 EdgeError）。`listOptions` 的也一样 */
    signal?: AbortSignal
  }): Promise<DriverSession>
  /**
   * `detect` 和 `listOptions` 有了结果就返回，适配器在后台收拾。这里等它们都收拾完，
   * 正在做的也等；打开的会话不归它管。不会抛出错误，之后驱动照样能用
   */
  close(): Promise<void>
}

export interface DriverSession {
  readonly nativeSessionId: string
  /** 打开后的整套选项，之后跟着变化更新 */
  readonly options: SessionOptions
  /** 派活前核实旧边界。只有确定的新会话能从空目录开始。 */
  prepareTools?(executionId: string, signal: AbortSignal): Promise<string | null | undefined>
  /** 计划审批调用者须先将返回的范围及更新可靠落盘，再答复原卡。 */
  prepareApproval?(approvalNativeId: string, optionId: string): Promise<ToolActivity[]>
  prompt(text: string): void
  cancel(): void
  answerApproval(approvalNativeId: string, optionId: string): void | Promise<void>
  setOption(id: OptionId, value: string): Promise<SessionOptions>
  /** 只能有一个消费者；close 或 error 之后结束 */
  readonly events: AsyncIterable<DriverEvent>
  close(): Promise<void>
}

export type DriverEvent =
  /**
   * 只在重放里有：用户的一条消息，之后到下一条为止都是它的回合。`text` 是里面的文字，一字不差，
   * 用 `hashPrompt` 算出来，和进行中回合的标记对得上。适配器自己执行的命令（比如 /compact）没有，或者是别的话
   */
  | { type: 'turn_started'; replayed: true; text: string }
  | { type: 'message_delta'; messageId: string; text: string; replayed?: true }
  | { type: 'message_done'; messageId: string; replayed?: true }
  | ToolActivity
  /** 有工具开始通知不能唯一归属。仅标记该次执行的记录不完整，其他调用继续。 */
  | { type: 'tool_gap'; executionId: string }
  | {
      type: 'approval_requested'
      approvalNativeId: string
      callKey?: string
      plan?: true
      toolKind: string
      title: string
      detail: ApprovalDetail
      options: ApprovalOption[]
    }
  /** 审批的内容写不成文字，没有人能看、能回答。agent 在等它，收到的一方要取消回合 */
  | { type: 'approval_unreadable' }
  | { type: 'approval_withdrawn'; approvalNativeId: string }
  | {
      type: 'turn_end'
      reason: 'completed' | 'cancelled' | 'failed'
      usage?: Usage
      message?: string
    }
  | { type: 'options_changed'; options: SessionOptions }
  | { type: 'title_changed'; title: string }
  | { type: 'usage'; used: number; size: number }
  /**
   * 适配器或者它背后的 CLI 没了，这个会话对象不能再用。进行中的回合留下的命令这时已经结束。
   * `message` 是驱动自己的话，会进日志，不能带 agent 说的内容
   */
  | { type: 'error'; code: ErrorCode; message: string }

export type AgentProfile = {
  kind: AgentKind
  cliPath: string
  adapterCommand: string[]
  /** 用哪个环境变量把 cliPath 告诉适配器 */
  cliPathEnv: string
  /**
   * CLI 起的每条命令，环境里的哪个变量是它的 `toolCallId`。适配器没了以后靠它和我们自己的记号
   * 找出留下来的命令；没有的话就不找
   */
  toolCallEnv?: string
  env: Record<string, string>
  minCliVersion: string
  verifiedCliVersion: string
  /** 会显示账号或者改登录状态的 `/` 命令，不带斜杠，小写。以它们开头的消息不交给 agent */
  blockedCommands: string[]
}
