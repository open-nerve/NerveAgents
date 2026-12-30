// 由 make gen 生成，不要手改。

export const PROTOCOL_VERSION = 4

export const ERROR_CODES: readonly ErrorCode[] = [
  'machine_offline',
  'dir_not_found',
  'dir_not_a_directory',
  'dir_not_allowed',
  'dir_not_responding',
  'dir_duplicate',
  'agent_not_installed',
  'agent_not_signed_in',
  'agent_version_too_old',
  'agent_command_not_allowed',
  'turn_in_progress',
  'no_turn_in_progress',
  'session_not_found',
  'approval_not_pending',
  'option_invalid',
  'adapter_exited',
  'command_undelivered',
  'spool_full',
  'storage_error',
  'unauthorized',
  'rate_limited',
  'invalid_request',
  'internal',
  'command_result_unknown',
  'machine_not_found',
  'project_not_found',
  'native_session_lost',
  'enroll_code_invalid',
  'enroll_code_expired',
  'enroll_code_used',
  'enroll_code_revoked',
  'password_incorrect',
  'password_too_weak',
  'origin_mismatch',
  'session_in_use',
]

export interface EnrollRequest {
  /**
   * 接入码明文
   */
  code: string
  hostname: string
  platform: string
  arch: string
}
export interface EnrollResponse {
  machineId: string
  /**
   * 这台机器的长期凭证，只在这里返回一次
   */
  credential: string
}
export interface MachineOS {
  platform: string
  arch: string
  hostname: string
}
export interface AgentStatus {
  kind: 'codex'
  installed: boolean
  version?: string
  /**
   * 适配器支持的最低 CLI 版本
   */
  minVersion?: string
  /**
   * 我们验证过的 CLI 版本
   */
  verifiedVersion?: string
  signedIn?: boolean
  /**
   * 账号的套餐名称
   */
  plan?: string
}
/**
 * 任何协议版本都必须读得懂：允许未知字段，已有字段以后不能改
 */
export interface Hello {
  type: 'hello'
  protocolVersion: number
  edgeVersion: string
  machineId: string
  credential: string
  [k: string]: unknown
}
export interface HelloOK {
  type: 'hello_ok'
  serverVersion: string
}
/**
 * 任何协议版本都必须读得懂：允许未知字段，已有字段以后不能改，reason 的取值也不能增减
 */
export interface HelloRejected {
  type: 'hello_rejected'
  reason: 'protocol_mismatch' | 'credential_invalid'
  requiredProtocolVersion?: number
  message: string
  [k: string]: unknown
}
export interface MachineStatus {
  type: 'machine_status'
  os: MachineOS
  agents: AgentStatus[]
  /**
   * 本次完整的可读能力。省略表示没有可用能力。
   *
   * @minItems 1
   * @maxItems 64
   */
  toolReaders?: ToolReaderCapability[]
}
export interface ToolReaderCapability {
  driver: 'codex'
  version: string
  format: 1
  itemType: 'commandExecution' | 'fileChange' | 'mcpToolCall'
  runtime: 'unknown' | 'unsupported' | 'input' | 'output' | 'input_output' | 'changes' | 'result'
  history: 'unknown' | 'unsupported' | 'input' | 'output' | 'input_output' | 'changes' | 'result'
}
export interface Records {
  type: 'records'
  sessionId: string
  /**
   * Edge 已经落盘的连续确认，仅紧邻本批第一条时提供。旧队列不能按文件头推断。
   */
  confirmedSeq?: number
  /**
   * @minItems 1
   * @maxItems 500
   */
  records: (
    | AgentMessageRecord
    | ApprovalRequestedRecord
    | ApprovalResolvedRecord
    | TurnEndRecord
    | NoticeRecord
    | ToolTrackingRecord
    | ToolCallRecord
    | ToolUpdateRecord
    | ToolScopeRecord
    | ApprovalLinkRecord
  )[]
}
export interface AgentMessageRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  /**
   * agent 原生的编号，用于重放时去重；等于实时片段里的 messageId
   */
  nativeId: string
  kind: 'agent_message'
  body: AgentMessageBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId?: string
}
export interface AgentMessageBody {
  text: string
  /**
   * 内容超过单条上限，已截断
   */
  truncated?: true
}
export interface ApprovalRequestedRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'approval_requested'
  body: ApprovalRequestedBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId?: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey?: string
}
export interface ApprovalRequestedBody {
  /**
   * 由边缘生成，在会话内永不重复，适配器重启后也不重复
   */
  approvalId: string
  toolKind: string
  title: string
  detail: ApprovalDetail
  options: ApprovalOption[]
}
export interface ApprovalDetail {
  command?: string
  cwd?: string
  diffs?: FileDiff[]
  /**
   * 也会碰到、但 diffs 里没有或者没有给全的路径
   */
  paths?: string[]
  /**
   * 请求附带的文字，按顺序。认不出来的内容和多出来的字段写成 JSON
   */
  notes?: string[]
  /**
   * 请求的参数里除了 command 和 cwd 以外的字段，写成 JSON 文字，只用来显示
   */
  otherInput?: string
  /**
   * 审批内容未显示全，可能因长度限制被截断或因无法保存而清理
   */
  truncated?: true
}
export interface FileDiff {
  path: string
  /**
   * null 表示原来没有这个文件
   */
  oldText: string | null
  newText: string
  /**
   * 整个文件被删除，不是改成空文件
   */
  deleted?: true
}
export interface ApprovalOption {
  /**
   * agent 给出的选项编号，回答审批时原样带回
   */
  optionId: string
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
  label: string
}
export interface ApprovalResolvedRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'approval_resolved'
  body: ApprovalResolvedBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId?: string
}
export interface ApprovalResolvedBody {
  /**
   * 由边缘生成，在会话内永不重复，适配器重启后也不重复
   */
  approvalId: string
  outcome: 'answered' | 'expired'
  optionId?: string
}
export interface TurnEndRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'turn_end'
  body: TurnEndBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId?: string
}
export interface TurnEndBody {
  /**
   * interrupted：边缘程序或适配器进程在回合中途退出
   */
  reason: 'completed' | 'cancelled' | 'failed' | 'interrupted'
  usage?: Usage
  /**
   * 边缘计时的回合时长；重启后补记的 interrupted 没有这一项
   */
  durationMs?: number
  message?: string
}
export interface Usage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
}
export interface NoticeRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'notice'
  body: NoticeBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId?: string
}
export interface NoticeBody {
  /**
   * 提示的种类
   */
  code:
    | 'machine_offline'
    | 'dir_not_found'
    | 'dir_not_a_directory'
    | 'dir_not_allowed'
    | 'dir_not_responding'
    | 'dir_duplicate'
    | 'agent_not_installed'
    | 'agent_not_signed_in'
    | 'agent_version_too_old'
    | 'agent_command_not_allowed'
    | 'turn_in_progress'
    | 'no_turn_in_progress'
    | 'session_not_found'
    | 'approval_not_pending'
    | 'option_invalid'
    | 'adapter_exited'
    | 'command_undelivered'
    | 'spool_full'
    | 'storage_error'
    | 'unauthorized'
    | 'rate_limited'
    | 'invalid_request'
    | 'internal'
    | 'command_result_unknown'
    | 'machine_not_found'
    | 'project_not_found'
    | 'native_session_lost'
    | 'enroll_code_invalid'
    | 'enroll_code_expired'
    | 'enroll_code_used'
    | 'enroll_code_revoked'
    | 'password_incorrect'
    | 'password_too_weak'
    | 'origin_mismatch'
    | 'session_in_use'
  message: string
  /**
   * 只在 code 是 option_invalid 时有，指明是哪一项
   */
  option?:
    /**
     * 会话上可改的三项：模型、强度、档位
     */
    'model' | 'effort' | 'mode'
}
export interface ToolTrackingRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'tool_tracking'
  body: ToolTrackingBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId: string
}
export interface ToolTrackingBody {
  mode: 'enabled' | 'incomplete'
}
export interface ToolCallRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'tool_call'
  body: ToolCallBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId: string
}
export interface ToolCallBody {
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
  summary: ToolSummary
  ref?: ToolRef
}
export interface ToolSummary {
  action:
    | 'read_file'
    | 'change_file'
    | 'run_command'
    | 'run_test'
    | 'git_status'
    | 'search'
    | 'external'
    | 'delegate'
    | 'wait'
    | 'other'
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'
  runtime: 'unknown' | 'unsupported' | 'input' | 'output' | 'input_output' | 'changes' | 'result'
  history: 'unknown' | 'unsupported' | 'input' | 'output' | 'input_output' | 'changes' | 'result'
  /**
   * 单个项目内文件的相对路径，另核 UTF-8 不超过 512 字节
   */
  path?: string
  fileCount?: number
  /**
   * 固定操作分类，不含工具原名、用户输入或参数
   */
  hint?:
    | 'git_log'
    | 'git_diff'
    | 'git_show'
    | 'git_branch'
    | 'git_add'
    | 'git_commit'
    | 'git_fetch'
    | 'git_checkout'
    | 'git_switch'
    | 'git_ls_files'
    | 'git_rev_parse'
    | 'make_check'
    | 'make_build'
    | 'pnpm_build'
    | 'npm_build'
    | 'pnpm_lint'
    | 'pnpm_typecheck'
    | 'go_build'
    | 'go_vet'
    | 'go_fmt'
    | 'ls_files'
    | 'rg_files'
    | 'git_status_short'
    | 'go_test'
    | 'pnpm_test'
    | 'npm_test'
    | 'cargo_test'
    | 'pytest'
    | 'make_test'
    | 'vitest_run'
    | 'rg_search'
    | 'grep_search'
    | 'web_search'
    | 'github_fetch_file'
    | 'github_search_code'
    | 'github_get_issue'
    | 'github_list_issues'
    | 'github_get_pull_request'
    | 'github_get_file_contents'
    | 'playwright_navigate'
    | 'playwright_snapshot'
    | 'playwright_click'
    | 'playwright_screenshot'
    | 'view_image'
  /**
   * 运行时提取的单行标题，省略号计入 320 个字符。写入前另做敏感信息检查
   */
  preview?: string
}
export interface ToolRef {
  driver: 'codex'
  format: 1
  bindingVersion: number
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  scopeId: string
  state: 'pending' | 'confirmed' | 'unavailable' | 'conflict'
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  threadId?: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  nativeTurnId?: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  itemId?: string
  itemType?: 'commandExecution' | 'fileChange' | 'mcpToolCall'
}
export interface ToolUpdateRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'tool_update'
  body: ToolCallBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId: string
}
export interface ToolScopeRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'tool_scope'
  body: ToolScopeBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId: string
}
export interface ToolScopeBody {
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  scopeId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  threadId: string
  /**
   * @minItems 1
   * @maxItems 200
   *
   * Items: 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  turnIds: string[]
}
export interface ApprovalLinkRecord {
  /**
   * 边缘按会话从 1 递增的编号
   */
  seq: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'approval_link'
  body: ApprovalLinkBody
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  eventId: string
}
export interface ApprovalLinkBody {
  approvalId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
}
export interface RecordsAck {
  type: 'records_ack'
  sessionId: string
  /**
   * 该会话连续处理至此，含已明确拒收的项
   */
  ackedSeq: number
  /**
   * 逐项按序号严格递增，不得超过本次确认。Edge 持久化处置后才可清队
   *
   * @minItems 1
   * @maxItems 500
   */
  rejected?: RecordRejection[]
}
export interface RecordRejection {
  seq: number
  reason: 'invalid_record' | 'record_too_large' | 'approval_unavailable'
}
/**
 * 仅暂停本连接上的该会话。无确认号，不得清队。重连后从落盘的待发项重新核对。
 */
export interface RecordsPaused {
  type: 'records_paused'
  sessionId: string
  reason: 'record_conflict'
}
export interface SessionGone {
  type: 'session_gone'
  sessionId: string
}
export interface SessionInfo {
  type: 'session_info'
  sessionId: string
  title?: string
  options?: SessionOptions
}
/**
 * agent 当前提供的可选项；某一项为 null 表示没有这一项
 */
export interface SessionOptions {
  model: OptionChoice | null
  effort: OptionChoice | null
  mode: OptionChoice | null
}
export interface OptionChoice {
  /**
   * 当前选中项的 value
   */
  current: string
  choices: Choice[]
}
export interface Choice {
  value: string
  label: string
  description?: string
}
export interface Live {
  type: 'live'
  sessionId: string
  turnId: string
  event: MessageDeltaEvent | UsageEvent
}
export interface MessageDeltaEvent {
  kind: 'message_delta'
  messageId: string
  /**
   * 这段文字在整条消息里的起始位置，按 JavaScript 字符串的长度计。网页从这个位置起覆盖，所以重复收到不会显示两遍
   */
  offset: number
  text: string
}
export interface UsageEvent {
  kind: 'usage'
  /**
   * 已占用的上下文量
   */
  used: number
  /**
   * 上下文总量
   */
  size: number
}
export interface Watch {
  type: 'watch'
  sessionId: string
  /**
   * 是否有网页在看这个会话，决定要不要发实时内容
   */
  on: boolean
}
export interface CheckDirParams {
  path: string
}
export interface ListOptionsParams {
  agent: 'codex'
  cwd: string
}
export interface PromptParams {
  sessionId: string
  turnId: string
  text: string
  agent: 'codex'
  cwd: string
  /**
   * null 表示这是会话的第一条消息
   */
  nativeSessionId: string | null
  options: ChosenOptions
  /**
   * 中心处理到的最大 seq，跳过的也算，没有则为 0。边缘给新记录编的号，是本机记得的最大号和它两者中较大的那个加一
   */
  lastSeq: number
  /**
   * 由中心按产品回合选择，旧指令缺失时沿用旧模式
   */
  trackTools?: boolean
}
/**
 * 用户选定的值；没有的项沿用 CLI 自己的当前值
 */
export interface ChosenOptions {
  model?: string
  effort?: string
  mode?: string
}
export interface CancelParams {
  sessionId: string
  turnId: string
}
export interface AnswerApprovalParams {
  sessionId: string
  /**
   * 由边缘生成，在会话内永不重复，适配器重启后也不重复
   */
  approvalId: string
  optionId: string
}
export interface SetOptionParams {
  sessionId: string
  agent: 'codex'
  cwd: string
  nativeSessionId: string
  /**
   * 改动之前的选项
   */
  options: ChosenOptions
  /**
   * 会话上可改的三项：模型、强度、档位
   */
  option: 'model' | 'effort' | 'mode'
  value: string
}
export interface CloseSessionParams {
  sessionId: string
}
export interface CheckDirCommand {
  type: 'command'
  commandId: string
  kind: 'check_dir'
  params: CheckDirParams
}
export interface ListOptionsCommand {
  type: 'command'
  commandId: string
  kind: 'list_options'
  params: ListOptionsParams
}
export interface PromptCommand {
  type: 'command'
  commandId: string
  kind: 'prompt'
  params: PromptParams
}
export interface CancelCommand {
  type: 'command'
  commandId: string
  kind: 'cancel'
  params: CancelParams
}
export interface AnswerApprovalCommand {
  type: 'command'
  commandId: string
  kind: 'answer_approval'
  params: AnswerApprovalParams
}
export interface SetOptionCommand {
  type: 'command'
  commandId: string
  kind: 'set_option'
  params: SetOptionParams
}
export interface CloseSessionCommand {
  type: 'command'
  commandId: string
  kind: 'close_session'
  params: CloseSessionParams
}
export interface CheckDirResult {
  /**
   * 解析符号链接之后的真实路径
   */
  resolvedPath: string
}
export interface ListOptionsResult {
  options: SessionOptions
}
export interface PromptResult {
  nativeSessionId: string
}
export interface SetOptionResult {
  options: SessionOptions
}
export interface CommandResult {
  type: 'command_result'
  commandId: string
  ok: boolean
  /**
   * 形状由指令的 kind 决定，见各个 …Result 定义
   */
  result?: {
    [k: string]: unknown
  }
  error?: ErrorDetail
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  promptBinding?: string
}
export interface ErrorDetail {
  code:
    | 'machine_offline'
    | 'dir_not_found'
    | 'dir_not_a_directory'
    | 'dir_not_allowed'
    | 'dir_not_responding'
    | 'dir_duplicate'
    | 'agent_not_installed'
    | 'agent_not_signed_in'
    | 'agent_version_too_old'
    | 'agent_command_not_allowed'
    | 'turn_in_progress'
    | 'no_turn_in_progress'
    | 'session_not_found'
    | 'approval_not_pending'
    | 'option_invalid'
    | 'adapter_exited'
    | 'command_undelivered'
    | 'spool_full'
    | 'storage_error'
    | 'unauthorized'
    | 'rate_limited'
    | 'invalid_request'
    | 'internal'
    | 'command_result_unknown'
    | 'machine_not_found'
    | 'project_not_found'
    | 'native_session_lost'
    | 'enroll_code_invalid'
    | 'enroll_code_expired'
    | 'enroll_code_used'
    | 'enroll_code_revoked'
    | 'password_incorrect'
    | 'password_too_weak'
    | 'origin_mismatch'
    | 'session_in_use'
  message: string
  /**
   * 只在 code 是 option_invalid 时有，指明是哪一项
   */
  option?:
    /**
     * 会话上可改的三项：模型、强度、档位
     */
    'model' | 'effort' | 'mode'
}
export interface CommandResultAck {
  type: 'command_result_ack'
  commandId: string
}
export interface CommandsPending {
  type: 'commands_pending'
  commandIds: string[]
}
export interface SeenCommand {
  commandId: string
  ok: boolean
  /**
   * 形状由指令的 kind 决定，见各个 …Result 定义
   */
  result?: {
    [k: string]: unknown
  }
  error?: ErrorDetail
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  promptBinding?: string
}
export interface CommandsState {
  type: 'commands_state'
  seen: SeenCommand[]
  /**
   * 收到了、正在执行的指令，结果稍后用 command_result 报；中心继续等，不重发
   */
  running: string[]
  unseen: string[]
}
export interface ToolDetailResult {
  type: 'tool_detail_result'
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  requestId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  sessionId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  turnId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
  bindingVersion: number
  ok: boolean
  detail?: ToolDetail
  reason?:
    | 'unsupported'
    | 'offline'
    | 'upgrade_required'
    | 'busy'
    | 'timeout'
    | 'unavailable'
    | 'not_found'
    | 'deleted'
    | 'ambiguous'
    | 'stale'
    | 'finished'
    | 'cancelled'
}
export interface ToolDetail {
  source: 'runtime' | 'history'
  /**
   * UTC、带毫秒的 ISO 时间
   */
  capturedAt: string
  nativeCoverage: 'unknown' | 'partial' | 'complete'
  truncated: boolean
  /**
   * @minItems 1
   * @maxItems 10000
   */
  blocks: ToolContentBlock[]
  exitCode?: number
  durationMs?: number
}
export interface ToolContentBlock {
  kind: 'command' | 'arguments' | 'output' | 'change' | 'result' | 'error'
  state: 'present' | 'empty' | 'not_received' | 'not_supported' | 'missing' | 'omitted'
  text?: string
}
export interface ToolDetailRead {
  type: 'tool_detail_read'
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  requestId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  sessionId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  turnId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
  bindingVersion: number
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  projectId: string
  cwd: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  machineId: string
  ref: ToolRef
  phase: 'runtime' | 'history'
  remainingMs: number
}
export interface ToolDetailCancel {
  type: 'tool_detail_cancel'
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  requestId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  sessionId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  turnId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
  bindingVersion: number
}
export interface ErrorBody {
  error: ErrorDetail
}
export interface LoginRequest {
  password: string
}
export interface ChangePasswordRequest {
  currentPassword: string
  newPassword: string
}
export interface Me {
  serverVersion: string
  /**
   * 中心提供下载的边缘程序版本，用来判断机器是否落后
   */
  edgeVersion: string
}
export interface EnrollCode {
  id: string
  status: 'unused' | 'used' | 'revoked' | 'expired'
  /**
   * UTC、带毫秒的 ISO 时间
   */
  createdAt: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  expiresAt: string
}
export interface CreatedEnrollCode {
  id: string
  /**
   * 接入码明文，只在创建时返回这一次
   */
  code: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  expiresAt: string
  installCommand: string
}
/**
 * 网页按概览上的类型和阶段，核对本次连接的可读能力。省略的类型不可读。
 */
export interface ToolReader {
  kind: 'command' | 'changes' | 'integration'
  runtime: 'unknown' | 'unsupported' | 'input' | 'output' | 'input_output' | 'changes' | 'result'
  history: 'unknown' | 'unsupported' | 'input' | 'output' | 'input_output' | 'changes' | 'result'
}
export interface Machine {
  id: string
  name: string
  /**
   * needs_upgrade：边缘的协议版本和中心不一致，升级前不能工作
   */
  status: 'online' | 'offline' | 'needs_upgrade'
  lastSeenAt: string | null
  edgeVersion: string | null
  os: MachineOS | null
  /**
   * 仅新版网页可见。缺省即本次连接未确认任何能力。
   *
   * @maxItems 3
   */
  toolReaders?: ToolReader[]
  agents: AgentStatus[]
}
export interface EnrollCodeList {
  items: EnrollCode[]
}
export interface MachineList {
  items: Machine[]
}
export interface ProjectList {
  items: Project[]
}
export interface Project {
  id: string
  machineId: string
  path: string
  name: string
}
export interface SessionList {
  items: Session[]
}
export interface Session {
  id: string
  projectId: string
  agent: 'codex'
  title: string | null
  chosenOptions: ChosenOptions
  options: SessionOptions | null
  currentTurn: Turn | null
  /**
   * UTC、带毫秒的 ISO 时间
   */
  createdAt: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  updatedAt: string
}
export interface Turn {
  id: string
  /**
   * 回合在会话里的序号
   */
  index: number
  status: 'running' | 'awaiting_approval' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
  /**
   * UTC、带毫秒的 ISO 时间
   */
  startedAt: string
  endedAt: string | null
  usage?: Usage
}
export interface RenameRequest {
  name: string
}
export interface CreateProjectRequest {
  path: string
  name?: string
}
export interface CreateSessionRequest {
  agent: 'codex'
  options: ChosenOptions
}
export interface UpdateSessionRequest {
  title: string
}
export interface UserMessageBody {
  text: string
}
export interface ApprovalState {
  status: 'pending' | 'answered' | 'expired'
  optionId?: string
}
export interface ApprovalBody {
  /**
   * 由边缘生成，在会话内永不重复，适配器重启后也不重复
   */
  approvalId: string
  toolKind: string
  title: string
  detail: ApprovalDetail
  options: ApprovalOption[]
  state: ApprovalState
}
export interface UserMessageTimelineRecord {
  /**
   * 中心分配的记录编号，决定显示顺序
   */
  id: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'user_message'
  body: UserMessageBody
}
export interface AgentMessageTimelineRecord {
  /**
   * 中心分配的记录编号，决定显示顺序
   */
  id: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'agent_message'
  /**
   * 等于边缘记录的 nativeId，也就是实时片段里的 messageId；网页据此用整段替换实时片段
   */
  messageId: string
  body: AgentMessageBody
}
export interface ApprovalTimelineRecord {
  /**
   * 中心分配的记录编号，决定显示顺序
   */
  id: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'approval'
  body: ApprovalBody
}
export interface TurnEndTimelineRecord {
  /**
   * 中心分配的记录编号，决定显示顺序
   */
  id: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'turn_end'
  body: TurnEndBody
}
export interface NoticeTimelineRecord {
  /**
   * 中心分配的记录编号，决定显示顺序
   */
  id: number
  turnId: string
  /**
   * 只用来显示：边缘上传的记录用边缘的时间，中心写的用中心的时间
   */
  at: string
  kind: 'notice'
  body: NoticeBody
}
export interface RecordPage {
  /**
   * 按编号从小到大
   */
  records: (
    | UserMessageTimelineRecord
    | AgentMessageTimelineRecord
    | ApprovalTimelineRecord
    | TurnEndTimelineRecord
    | NoticeTimelineRecord
  )[]
  hasMore: boolean
}
export interface PromptRequest {
  /**
   * 网页发送时确认的会话选项。中心将其与实际准备下发的选项逐项核对。旧客户端可省略。
   */
  expectedOptions?: ChosenOptions
  text: string
}
export interface PromptResponse {
  turnId: string
  commandId: string
}
/**
 * 只取消用户看到的这一回合。旧客户端可以省略整个请求正文，仍按当前回合处理。
 */
export interface CancelRequest {
  expectedTurnId: string
}
/**
 * 取消和回答审批的响应，不等边缘执行完；之后的进展看 command 事件
 */
export interface CommandAccepted {
  commandId: string
}
export interface AnswerApprovalRequest {
  optionId: string
}
export interface SetOptionRequest {
  /**
   * 会话上可改的三项：模型、强度、档位
   */
  option: 'model' | 'effort' | 'mode'
  value: string
}
export interface CommandState {
  id: string
  kind:
    | 'check_dir'
    | 'list_options'
    | 'prompt'
    | 'cancel'
    | 'answer_approval'
    | 'set_option'
    | 'close_session'
  sessionId: string | null
  /**
   * unknown：发出后连接断开，结果未知；undelivered：边缘没见过且已过期限
   */
  status: 'pending' | 'sent' | 'unknown' | 'done' | 'failed' | 'undelivered'
  error?: ErrorDetail
}
export interface Subscribe {
  type: 'subscribe'
  sessionId: string
}
export interface Unsubscribe {
  type: 'unsubscribe'
  sessionId: string
}
/**
 * 对 subscribe 的答复：从这里开始，这个会话的事件都会推过来。网页每收到一次，就取一次记录
 */
export interface SubscribedPush {
  type: 'subscribed'
  session: Session
}
export interface RecordPush {
  type: 'record'
  sessionId: string
  record:
    | UserMessageTimelineRecord
    | AgentMessageTimelineRecord
    | ApprovalTimelineRecord
    | TurnEndTimelineRecord
    | NoticeTimelineRecord
}
export interface TurnPush {
  type: 'turn'
  sessionId: string
  turn: Turn
}
export interface ApprovalPush {
  type: 'approval'
  sessionId: string
  recordId: number
  state: ApprovalState
}
export interface LivePush {
  type: 'live'
  sessionId: string
  turnId: string
  event: MessageDeltaEvent | UsageEvent
}
export interface SessionPush {
  type: 'session'
  session: Session
}
export interface CommandPush {
  type: 'command'
  command: CommandState
}
export interface MachinePush {
  type: 'machine'
  machine: Machine
}
export interface SessionRemovedPush {
  type: 'session_removed'
  sessionId: string
}
export interface MachineRemovedPush {
  type: 'machine_removed'
  machineId: string
}
export interface KeepalivePush {
  type: 'keepalive'
}
/**
 * 按 recordId 升序。非空页回送首末编号，只计算 records 中的行。
 */
export interface PageWindow {
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  first?: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  last?: string
  hasBefore: boolean
  hasAfter: boolean
}
/**
 * 主列表首次读取可只带 view。分页和按原编号定位必须先取得 epoch。
 */
export interface HistoryQuery {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch?: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  before?: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  after?: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  around?: string
}
/**
 * 段成员、待审批查询共用。按 before、after 翻页或按 around 定位，只能指定一种位置。
 */
export interface WindowQuery {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  before?: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  after?: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  around?: string
}
export interface ToolLocation {
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  segmentId: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
}
export interface ApprovalLocation {
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  segmentId: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  approvalId: string
}
/**
 * 仅含网页可见的概览、当前阶段的可读性和已核实的审批位置。
 */
export interface ToolOverview {
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
  summary: ToolSummary
  reader?: 'command' | 'changes' | 'integration'
  availability:
    | 'available'
    | 'pending'
    | 'unsupported'
    | 'offline'
    | 'upgrade_required'
    | 'unavailable'
    | 'ambiguous'
    | 'deleted'
  /**
   * 只在定位列表未全部返回时给出原调用关联的审批总数。各张审批卡仍可从原段独立读取。
   */
  approvalCount?: number
  /**
   * @maxItems 10000
   */
  approvals: ApprovalLocation[]
}
export interface HistoryUserMessage {
  kind: 'user_message'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  body: UserMessageBody
}
export interface HistoryAgentMessage {
  kind: 'agent_message'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  messageId: string
  body: AgentMessageBody
}
export interface HistoryNotice {
  kind: 'notice'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  body: NoticeBody
}
export interface HistoryTurnEnd {
  kind: 'turn_end'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  body: TurnEndBody
}
export interface ToolRow {
  kind: 'tool_call'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  segmentId: string
  body: ToolOverview
}
/**
 * 旧卡没有所属段。仅待处理的卡可有 answerCommandId，表示已有答复等待确认。
 */
export interface ApprovalRow {
  kind: 'approval'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  segmentId?: string
  call?: ToolLocation
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  answerCommandId?: string
  body: ApprovalBody
}
/**
 * 整段累计。closedBy 为关闭本段的正式结论或回合结尾编号。queued 为尚未开始的调用，pending 为待审批，answered 为已答复但不能判定同意或拒绝。
 */
export interface SegmentSummary {
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  lastRecordId: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  closedBy?: string
  calls: number
  queued: number
  running: number
  succeeded: number
  failed: number
  cancelled: number
  unknown: number
  approvals: number
  pending: number
  approved: number
  refused: number
  answered: number
  expired: number
}
/**
 * recordId 取首个成员的记录编号，revision 随任一成员的可见变化推进。
 */
export interface SegmentRow {
  kind: 'segment'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  turnId: string
  /**
   * UTC、带毫秒的 ISO 时间
   */
  at: string
  body: SegmentSummary
}
/**
 * 按整个回合判断覆盖范围、最终正文和可归因的拒绝。未开始和未启用跟踪的回合不显示零次调用。
 */
export interface TurnOutcome {
  coverage: 'legacy' | 'pending' | 'unstarted' | 'complete' | 'incomplete'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  finalRecordId?: string
  rejectedApprovalId?: string
}
export interface TurnCoverage {
  kind: 'turn'
  turnId: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  body: TurnOutcome
}
/**
 * 上页最后一个对象的位置。同一修订可有多项，回合以 turnId 定位，其他行以 recordId 定位。
 */
export interface ChangeCursor {
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  kind: 'user_message' | 'agent_message' | 'notice' | 'turn_end' | 'approval' | 'segment' | 'turn'
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  recordId?: string
  turnId?: string
}
/**
 * after 是已确认的修订号。续页必须保持 after 和上界 upper 不变，并附带上页的 next。
 */
export interface ChangesQuery {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  after: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  upper?: string
  next?: ChangeCursor
}
/**
 * 主列表及其涉及的回合。segments 另附相交但首成员在页外的段，不计入 page。
 */
export interface HistoryPage {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  page: PageWindow
  /**
   * @maxItems 200
   */
  segments: SegmentRow[]
  /**
   * @maxItems 200
   */
  turns: TurnCoverage[]
  /**
   * @maxItems 200
   */
  records: (
    | HistoryUserMessage
    | HistoryAgentMessage
    | HistoryNotice
    | HistoryTurnEnd
    | ApprovalRow
    | SegmentRow
  )[]
}
/**
 * 单段成员。segment 带整段统计与本段修订，页面 revision 只表示本次数据库快照。
 */
export interface SegmentPage {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  page: PageWindow
  segment: SegmentRow
  /**
   * @maxItems 200
   */
  records: (ToolRow | ApprovalRow)[]
}
/**
 * 当前待处理的审批，含已占用待确认的卡。
 */
export interface PendingPage {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  page: PageWindow
  /**
   * @maxItems 200
   */
  records: ApprovalRow[]
}
/**
 * 按修订、对象类型、稳定编号升序。upper 为本轮固定上界，可能早于快照 revision。无 next 才表示本轮读完。
 */
export interface ChangesPage {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  upper: string
  /**
   * @maxItems 200
   */
  changes: (
    | HistoryUserMessage
    | HistoryAgentMessage
    | HistoryNotice
    | HistoryTurnEnd
    | ApprovalRow
    | SegmentRow
    | TurnCoverage
  )[]
  next?: ChangeCursor
}
export interface PromptRequestV2 {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 网页发送时确认的会话选项。中心将其与实际准备下发的选项逐项核对。旧客户端可省略。
   */
  expectedOptions: ChosenOptions
  text: string
}
export interface CancelRequestV2 {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  expectedTurnId: string
}
export interface AnswerApprovalRequestV2 {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  expectedTurnId: string
  optionId: string
}
/**
 * 本次指令占用这张审批卡时的修订号。指令完成不能替代卡片终态。
 */
export interface AnswerApprovalResponseV2 {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  commandId: string
  /**
   * 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。
   */
  claimedRevision: string
}
export interface SetOptionRequestV2 {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 会话上可改的三项：模型、强度、档位
   */
  option: 'model' | 'effort' | 'mode'
  value: string
}
/**
 * 详情查询的请求正文。会话和调用只由路径指定。
 */
export interface ToolDetailReadRequest {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
}
/**
 * view=2 连接的订阅回显。
 */
export interface SubscribedPushV2 {
  type: 'subscribed'
  session: Session
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
}
export interface TimelineChangedPush {
  type: 'timeline_changed'
  sessionId: string
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。
   */
  revision: string
}
/**
 * 仅返回给发起网页。详情与失败原因互斥，不暴露内部请求号和原生定位。
 */
export interface ToolDetailResponse {
  view: 2
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  epoch: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  sessionId: string
  /**
   * 产品标识或经过驱动核实的原生标识，不接受路径和任意文字
   */
  callKey: string
  ok: boolean
  detail?: ToolDetail
  reason?:
    | 'unsupported'
    | 'offline'
    | 'upgrade_required'
    | 'busy'
    | 'timeout'
    | 'unavailable'
    | 'not_found'
    | 'deleted'
    | 'ambiguous'
    | 'stale'
    | 'finished'
    | 'cancelled'
}

export type CommandKind =
  | 'check_dir'
  | 'list_options'
  | 'prompt'
  | 'cancel'
  | 'answer_approval'
  | 'set_option'
  | 'close_session'

export type Command =
  | CheckDirCommand
  | ListOptionsCommand
  | PromptCommand
  | CancelCommand
  | AnswerApprovalCommand
  | SetOptionCommand
  | CloseSessionCommand

export type EdgeToCenter =
  | Hello
  | MachineStatus
  | Records
  | SessionInfo
  | Live
  | CommandResult
  | CommandsState
  | ToolDetailResult

export type CenterToEdge =
  | HelloOK
  | HelloRejected
  | RecordsAck
  | RecordsPaused
  | SessionGone
  | Watch
  | Command
  | CommandResultAck
  | CommandsPending
  | ToolDetailRead
  | ToolDetailCancel

export type ToolReadFailure =
  | 'unsupported'
  | 'offline'
  | 'upgrade_required'
  | 'busy'
  | 'timeout'
  | 'unavailable'
  | 'not_found'
  | 'deleted'
  | 'ambiguous'
  | 'stale'
  | 'finished'
  | 'cancelled'

export type ErrorCode =
  | 'machine_offline'
  | 'dir_not_found'
  | 'dir_not_a_directory'
  | 'dir_not_allowed'
  | 'dir_not_responding'
  | 'dir_duplicate'
  | 'agent_not_installed'
  | 'agent_not_signed_in'
  | 'agent_version_too_old'
  | 'agent_command_not_allowed'
  | 'turn_in_progress'
  | 'no_turn_in_progress'
  | 'session_not_found'
  | 'approval_not_pending'
  | 'option_invalid'
  | 'adapter_exited'
  | 'command_undelivered'
  | 'spool_full'
  | 'storage_error'
  | 'unauthorized'
  | 'rate_limited'
  | 'invalid_request'
  | 'internal'
  | 'command_result_unknown'
  | 'machine_not_found'
  | 'project_not_found'
  | 'native_session_lost'
  | 'enroll_code_invalid'
  | 'enroll_code_expired'
  | 'enroll_code_used'
  | 'enroll_code_revoked'
  | 'password_incorrect'
  | 'password_too_weak'
  | 'origin_mismatch'
  | 'session_in_use'

export type RecordRejectionReason =
  | 'invalid_record'
  | 'record_too_large'
  | 'approval_unavailable'

export type AgentKind = 'codex'

/** 会话上可改的三项：模型、强度、档位 */
export type OptionId =
  | 'model'
  | 'effort'
  | 'mode'

/** UTC、带毫秒的 ISO 时间 */
export type Timestamp = string

export type TurnStatus =
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'interrupted'

/** interrupted：边缘程序或适配器进程在回合中途退出 */
export type TurnEndReason =
  | 'completed'
  | 'cancelled'
  | 'failed'
  | 'interrupted'

export type DurableRecord =
  | AgentMessageRecord
  | ApprovalRequestedRecord
  | ApprovalResolvedRecord
  | TurnEndRecord
  | NoticeRecord
  | ToolTrackingRecord
  | ToolCallRecord
  | ToolUpdateRecord
  | ToolScopeRecord
  | ApprovalLinkRecord

export type LiveEvent =
  | MessageDeltaEvent
  | UsageEvent

/** 产品标识或经过驱动核实的原生标识，不接受路径和任意文字 */
export type ToolIdentifier = string

/** 单个项目内文件的相对路径，另核 UTF-8 不超过 512 字节 */
export type ToolPath = string

export type ToolAction =
  | 'read_file'
  | 'change_file'
  | 'run_command'
  | 'run_test'
  | 'git_status'
  | 'search'
  | 'external'
  | 'delegate'
  | 'wait'
  | 'other'

/** 固定操作分类，不含工具原名、用户输入或参数 */
export type ToolHint =
  | 'git_log'
  | 'git_diff'
  | 'git_show'
  | 'git_branch'
  | 'git_add'
  | 'git_commit'
  | 'git_fetch'
  | 'git_checkout'
  | 'git_switch'
  | 'git_ls_files'
  | 'git_rev_parse'
  | 'make_check'
  | 'make_build'
  | 'pnpm_build'
  | 'npm_build'
  | 'pnpm_lint'
  | 'pnpm_typecheck'
  | 'go_build'
  | 'go_vet'
  | 'go_fmt'
  | 'ls_files'
  | 'rg_files'
  | 'git_status_short'
  | 'go_test'
  | 'pnpm_test'
  | 'npm_test'
  | 'cargo_test'
  | 'pytest'
  | 'make_test'
  | 'vitest_run'
  | 'rg_search'
  | 'grep_search'
  | 'web_search'
  | 'github_fetch_file'
  | 'github_search_code'
  | 'github_get_issue'
  | 'github_list_issues'
  | 'github_get_pull_request'
  | 'github_get_file_contents'
  | 'playwright_navigate'
  | 'playwright_snapshot'
  | 'playwright_click'
  | 'playwright_screenshot'
  | 'view_image'

export type ToolStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'unknown'

export type ToolCapability =
  | 'unknown'
  | 'unsupported'
  | 'input'
  | 'output'
  | 'input_output'
  | 'changes'
  | 'result'

export type ToolItemType =
  | 'commandExecution'
  | 'fileChange'
  | 'mcpToolCall'

/** needs_upgrade：边缘的协议版本和中心不一致，升级前不能工作 */
export type MachineState =
  | 'online'
  | 'offline'
  | 'needs_upgrade'

export type ReaderKind =
  | 'command'
  | 'changes'
  | 'integration'

export type TimelineRecord =
  | UserMessageTimelineRecord
  | AgentMessageTimelineRecord
  | ApprovalTimelineRecord
  | TurnEndTimelineRecord
  | NoticeTimelineRecord

/** unknown：发出后连接断开，结果未知；undelivered：边缘没见过且已过期限 */
export type CommandStatus =
  | 'pending'
  | 'sent'
  | 'unknown'
  | 'done'
  | 'failed'
  | 'undelivered'

export type WebToCenter =
  | Subscribe
  | Unsubscribe

export type CenterToWeb =
  | SubscribedPush
  | RecordPush
  | TurnPush
  | ApprovalPush
  | LivePush
  | SessionPush
  | CommandPush
  | MachinePush
  | SessionRemovedPush
  | MachineRemovedPush
  | KeepalivePush

/** 十进制字符串，范围为 0 至 9223372036854775807。网页按整数比较，初始快照可为 0。 */
export type Revision = string

/** 记录编号、段编号和已占用的修订号均从 1 开始，范围不超过有符号 64 位整数。 */
export type PositiveLong = string

export type HistoryRecord =
  | HistoryUserMessage
  | HistoryAgentMessage
  | HistoryNotice
  | HistoryTurnEnd
  | ApprovalRow
  | SegmentRow

export type SegmentMember =
  | ToolRow
  | ApprovalRow

export type TimelineChange =
  | HistoryRecord
  | TurnCoverage

export type CenterToWebV2 =
  | SubscribedPushV2
  | TimelineChangedPush
  | TurnPush
  | LivePush
  | SessionPush
  | CommandPush
  | MachinePush
  | SessionRemovedPush
  | MachineRemovedPush
  | KeepalivePush
