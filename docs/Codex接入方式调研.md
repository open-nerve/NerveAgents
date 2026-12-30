# 交互式 Codex CLI 与 NerveAgents 的 Harness 对比

> 2026-12-30 · Linux · NerveAgents `d74fe72` · Codex CLI `0.179.0` · `@agentclientprotocol/codex-acp` `2.18.0` · ACP v1

**两种接入方式共享 Codex 的核心执行循环，完整的任务体验有差异。** 这里的 Harness 指把用户要求、项目上下文、模型调用、工具执行和反馈组织起来，让 agent 能持续完成任务的那部分软件。

对单个仓库里的读代码、改文件、执行命令等任务，两个入口都使用 Codex Core。实测中，基础指令、项目规则、技能清单和多 agent 指令一致，命令结果也都回到了下一次模型请求。对需要中途澄清、跨会话协作或创建 Git 工作树的任务，客户端提供的工具和回答渠道会直接改变模型接下来能做什么。

本次没有比较在线模型完成真实开发任务的成功率。**请求内容接近，不能证明交付质量、速度或成本相同。**

## 1. 两条路径在哪里汇合

这里比较的是在终端直接运行 `codex` 打开的交互界面（TUI）。非交互式的 `codex exec` 不在本次范围内。

```text
交互式 codex → TUI ───────────────────────────┐
                                              ├→ App Server → Codex Core → 模型
网页 → 中心 → 边缘程序 → ACP v1 → codex-acp ──┘
```

图中的汇合表示两边复用同一套实现。两个入口可以各自启动进程、打开独立会话。

- **Codex Core** 组织模型输入、执行工具、把结果放回上下文，并负责自动压缩和原生会话历史。App Server 把这些能力开放给客户端，也能在工作中向客户端请求审批或用户输入。见 OpenAI 的 [Agent 循环说明](https://openai.com/index/unrolling-the-codex-agent-loop/)和 [App Server 架构说明](https://openai.com/index/unlocking-the-codex-harness/)。
- **交互终端** 在本次核对的版本中已经是 App Server 客户端。它可以连接本地守护进程、启动进程内的 App Server，或连接远端。早期架构文章把这项迁移列为计划，当前行为以 [0.179.0 的启动代码](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/lib.rs#L1096-L1142)为准。
- **NerveAgents** 的[边缘程序](../edge/src/agents/codex.ts#L48-L68)通过 `CODEX_PATH` 指定本机 Codex。[适配器](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/README.md)启动 `codex app-server`，在 ACP 与 App Server 之间转换请求和事件。核对安装配置时，边缘服务和终端指向同一个 Codex 可执行文件和同一个 `CODEX_HOME`。其他机器的服务环境、项目目录、信任状态和启动参数可能不同。

## 2. 本地对照实验

在伪终端里运行真实的交互式 CLI。另一边从项目源码加载 `codexProfile` 和 `createAcpDriver`，使用项目锁定的[适配器版本](../edge/package.json)。每组在同一个临时 Git 仓库各开一个新会话，使用相同的临时 Codex 配置、模拟身份和用户输入。仓库里有测试用的 `AGENTS.md` 和自定义技能。配置中接入一个本地测试 MCP 服务，关闭联网搜索。

两边都向本机模拟的 Responses API 发请求。模拟服务按预定顺序返回工具调用，真实的 Codex 执行工具。比较主任务首次请求、工具执行后发出的请求，以及客户端收到的事件。单独生成标题的请求、消息编号、缓存键等不参与正文比较。

这个实验覆盖终端和边缘驱动到模型接口之间的路径，没有启动网页和中心，也没有使用个人登录凭据或在线模型。项目已有的真实 Codex 检查结果另见 [v0.1 验收记录](v0.1/04-验收记录.md)。

### 2.1 使用相同模型档位，保留各自的审批默认值

| 对比项 | 交互终端 | 边缘程序经 ACP |
|---|---|---|
| 模型及回合元数据中的推理档位 | `gpt-6.3-astra`，`ultra` | 相同 |
| 主请求的 `reasoning.effort` | `xhigh` | `xhigh` |
| 主请求的 `reasoning.context` | `all_turns` | `all_turns` |
| 主请求的 `reasoning.summary` | 未传 | `auto` |
| 沙箱 | `workspace-write` | `workspace-write` |
| 自动审批标志 | 关 | 开 |
| 首轮直接提供的工具组 | `functions`、`clock`、`collaboration` | 工具定义一致 |
| 执行 `printf PARITY_RESULT` | 退出码 0，下一次请求包含输出 | 相同 |

逐段比较首轮输入的 10 段文本，差异出现在权限指令和延迟加载的工具清单。其余 8 段相同，包括基础指令、配置的开发者指令、技能清单、多 agent 角色和委派指令、项目规则、环境信息和用户输入。

两个入口的回合元数据都记录了 `ultra`，请求体中的推理强度都为 `xhigh`。这个差异在两条路径中都存在，无法据此认定 ACP 降低了推理强度，也无法推算服务端实际分配的计算量。`summary` 控制推理摘要，适配器会[在提交回合时显式设置它](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/src/CodexAcpClient.ts#L1665-L1699)。

### 2.2 对齐审批和摘要后，测试同一回合内的问答

两边在临时配置中加入以下设置。此时首轮 10 段输入文本中只有延迟加载的工具清单不同。

```toml
sandbox_mode = "workspace-write"
approval_policy = "on-request"
approvals_reviewer = "user"
model_reasoning_summary = "auto"
```

模拟模型调用 `request_user_input_async` 询问要处理哪个组件，选项为 `EdgeTest` 和 `WebTest`。两边都先收到 `accepted=true`，表示问题已被接收，此时用户还没有作答。

| 观察点 | 交互终端 | 边缘程序经 ACP |
|---|---|---|
| 问题送达 | 可交互的选项 | `message_delta` 中的问题和选项文字 |
| 回合进行中 | 测试脚本在终端选中 `WebTest` | 当前驱动没有回答该问题的接口 |
| 同一回合第三次模型请求 | 包含用户选择的 `WebTest` | 没有用户回答 |

两边都能提出问题。实际差距在于用户能否在 agent 继续工作时把决定传回去。遇到需要确认范围的任务，模型可能在缺少这条信息的情况下继续执行。

另测同步工具 `request_user_input`，本例在 Default 模式下两个入口都报告不可用。若 App Server 发起同步提问，未声明表单能力的客户端会触发适配器的[空答案回退](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/src/CodexElicitationHandler.ts#L379-L394)。这条来自源码，未实测 Plan 模式。

### 2.3 换一个直接提供 shell 工具的模型配置

使用 `gpt-5.5 / high` 和第 2.2 节的配置。首轮直接列出的 9 个工具定义一致，延迟加载的工具仍有差异。两边执行相同的 `printf`，均出现相同的沙箱环境提示，命令均以 0 退出，后续请求均含预期输出。

## 3. 终端和适配器分别改变了什么

### 3.1 终端向模型提供了额外工具

第 2.1 节的实验还让两边的 `functions.exec` 读取 `ALL_TOOLS`。以下只统计其中的嵌套工具，不含外层工具组。两边共有 10 个，另有 13 个只在终端出现、3 个只在 ACP 样本出现。

| 本次可见范围 | 能力 | 工具名 |
|---|---|---|
| 两边共有 | 命令、编辑和看图 | `exec_command`、`write_stdin`、`apply_patch`、`view_image` |
| 两边共有 | MCP 资源和测试服务 | `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`、`mcp__parityprobe__local_parity` |
| 两边共有 | 时间与提问 | `clock__curr_time`、`message_user__request_user_input` |
| 仅终端 | 查阅和等待其他任务 | `list_threads`、`list_archived_threads`、`read_thread`、`wait_threads` |
| 仅终端 | 创建、分叉、发送消息和管理任务 | `create_thread`、`fork_thread`、`send_message_to_thread`、`set_thread_title`、`set_thread_archived` |
| 仅终端 | 管理 Git 工作树和打开内容 | `create_worktree`、`list_worktrees`、`get_worktree_creation_status`、`open_in_codex` |
| 仅 ACP 样本 | 目标管理 | `goals__create_goal`、`goals__get_goal`、`goals__update_goal` |

表中仅终端可见的工具省略了共同前缀 `mcp__codex_tui__`。TUI 在本地启动时[注册自己的 MCP 服务](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/app/startup.rs#L789-L819)，提供[跨会话操作](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/dynamic_tools.rs#L165-L263)，并根据当前环境[增加工作树等工具](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/dynamic_tools_mcp.rs#L226-L270)。直接连接 App Server 不会自动获得这个 TUI 服务。

终端还会根据模型目录中是否支持 Persistent 模式，决定是否在新会话中[关闭 Goals](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/app_server_session.rs#L1404-L1427)。实验只清点了可见的工具名称，没有逐个执行。版本、模型、启动方式和项目状态都可能改变清单。

### 3.2 权限、项目配置和指令

- **审批人。** 未显式配置权限且管理策略允许时，适配器为新会话[请求自动审批](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/docs/permissions.md#initial-and-restored-modes)。`workspace-write` 和 `agent` 两档都可写工作区，前者交给用户审批，后者使用自动审核。相同的沙箱仍可能产生不同的审批过程。
- **项目信任。** 适配器在部分未记录信任决定的目录上会[给会话补充信任配置](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/src/CodexConfigOverride.ts#L33-L75)，可能影响项目级配置的加载。实验使用已标为可信的临时仓库。
- **输出和技能。** 功能开关开启时，TUI 可[补充终端可视化指令](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/terminal_visualization_instructions.rs)，引导模型使用表格和 ASCII 图。适配器会[禁用 `visualize:visualize`](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/src/UnsupportedSkills.ts)，以免向客户端返回无法渲染的内容。普通测试技能在两边均可见。

## 4. NerveAgents 当前接入了哪些能力

下表结合 [App Server 协议](https://developers.openai.com/codex/app-server/)、[适配器 2.18.0 的能力说明](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/README.md)和项目代码。除第 2 节标明的实验外，以下是接口和实现核对结果。

| 能力 | 原生能力和当前接入情况 |
|---|---|
| 模型、推理强度、权限 | [选项解析](../edge/src/driver/acp/options.ts#L5-L11)只保留模型、推理强度和权限档位。`mode` 表示权限，Plan 属于 `collaboration_mode`。网页没有独立的 Plan 或速度档位选择。 |
| 中途追加要求 | 终端可[向正在运行的回合提交新输入](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/tui/src/app_server_session/user_message_submission.rs#L218-L263)。适配器支持 [ACP v1 的 `_session/steering`](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/docs/steering.md)。[当前驱动](../edge/src/driver/acp/acp-driver.ts#L108-L118)遇到已有回合时返回 `turn_in_progress`。 |
| 审批和问答 | 边缘程序处理权限审批，但[初始化](../edge/src/driver/acp/connection.ts#L130-L135)没有声明表单能力。[异步问答](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/docs/async-questions.md)因此只传出问题文字。 |
| 子 agent | 两边都提供了委派指令和 `collaboration` 工具。当前 ACP v1 客户端未声明[独立子会话能力](https://github.com/agentclientprotocol/codex-acp/blob/v2.18.0/docs/subagent-sessions.md)，子任务活动按普通工具调用呈现。实验没有派出子 agent。 |
| 图片、资源和目录 | 适配器支持图片、资源和附加目录。当前[创建会话和发消息](../edge/src/driver/acp/acp-driver.ts#L87-L118)使用一个工作目录和纯文本输入。模型通过工具查看本地图片与用户上传图片是两个不同的入口。 |
| 计划、后台任务和工具详情 | 终端和适配器能提供更多过程信息。边缘程序的[事件转换](../edge/src/driver/acp/translate.ts#L289-L309)保留文字、工具活动、标题和用量，未单独展示结构化计划或后台任务列表。 |
| 本机 MCP 与命令执行 | `mcpServers: []` 表示客户端没有额外传入 MCP 服务。实验中两边都发现了配置文件里的测试服务。ACP 初始化的 `terminal: false` 表示客户端不提供终端，Codex 仍能自行执行命令。 |
| 会话恢复 | [边缘程序](../edge/src/driver/acp/reopen.ts#L63-L73)按原生会话编号调用 `session/load` 或 `session/resume`，可续接项目已建立的会话。v0.1 尚未提供从网页浏览、导入任意终端会话的入口。 |

**网页展示的历史与模型使用的上下文要分开看。** 中心按[首版记录规则](v0.1/00-产品定位与首版边界.md#5-记录同步的原则)保存文字和审批，工具活动只实时转发。Codex 自己保留原生会话并把工具结果交回模型。即使网页只显示工具标题和状态，模型仍能收到命令输出。原生会话若被删除，中心仍可显示已保存的文字，却无法仅凭这些文字恢复原生会话。

## 5. 结论的适用范围

评估接入方式时，要区分谁提供能力、谁能使用能力。终端通过自己的 MCP 服务让模型操作其他任务和工作树。适配器已支持中途问答，当前边缘程序只接收问题文字。NerveAgents 则让用户从一个网页给多台机器派活并远程审批。**仅把 ACP 换成直连 App Server，既不会自动注册终端工具，也不会自动补齐网页问答。**

尚未验证长任务中的自动压缩效果、真实子 agent 协作、钩子执行、完整插件环境及在线模型的任务成功率。本文记录当时的实现和实验结果，不设定后续版本范围或优化优先级。
