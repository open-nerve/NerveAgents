// 假 agent 的剧本类型和启动准备。真正演剧本的是同目录的 bin.mjs
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

type FakeChoice = { value: string; name: string; description?: string }

export type FakeOption = {
  id: string
  name: string
  category: string
  currentValue: string
  options: (FakeChoice | { group: string; name: string; options: FakeChoice[] })[]
}

/** 让一个请求报内部错误；details 放在 data.details 里 */
export type FakeError = { message: string; details?: string }

/** 每处改动都带着和真实适配器一样的 `_meta.kind`：新文件是 add，别的是 update，删除要写明 */
export type Diff = { path: string; oldText: string | null; newText: string; kind?: 'delete' }

export type Scenario = {
  cliVersion?: string // 默认 '0.200.0'，由假的 CLI 报出
  // 默认已登录，状态在 initialize 之后才推。unknown 是一直不知道；immediate 是查的时候就答得出、不推送
  auth?: {
    state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
    plan?: string
    immediate?: boolean
    pushFirst?: boolean // 第一次查状态时先推送，再应答 unknown
    exitAfterStatus?: boolean // 应答完查状态就退出
  }
  errors?: Partial<Record<'options' | 'newSession' | 'setOption' | 'authStatus', FakeError>>
  options?: FakeOption[] // 默认 model、thought_level、mode 各一项，编号故意和 Codex 不同
  linkedReset?: { when: { option: string; value: string }; drop: string } // 改成某个值后，另一项消失
  turns?: Step[][] // 第 n 条消息演第 n 段；演完了就只回一句话
  byPrompt?: Record<string, Step[]> // 多个会话同时演：按用户消息选剧本，并把回合应答也记下
  startup?: 'hang' | 'exit' // initialize 不应答，或立即退出
  protocolVersion?: number // initialize 报的版本，默认 1
  replayGapMs?: number // 重放时每条之前停这么久
  silentOn?: 'setOption' // 这个请求收下后永远不应答
  // 设成这个值的应答扣到下一条消息到来时才发：内容是收到请求那一刻的整套，也不推送
  holdSetOption?: string
  replayExitAfter?: number // 重放发出这么多条之后退出
  // 输入关掉之后：不写就马上退出；数字是再过这么多毫秒，在 dir 里写下文件 saved 才退出；never 是一直不退
  linger?: number | 'never'
}

// wire：照线路上的原样并进这一条的字段，盖住别的写法给出的同名字段。真实适配器各种审批的样子见 approvals.test.ts
// 里面写 "$nest:20000" 的地方，发出去的是这么多层数组：JSON.stringify 写不出来
// 说完的话才进历史：接着别的消息、工具调用、审批，或者回合结束，就算说完了；后面是 gate、wait、hang 就是说到一半
// gate 的 file、permission 的 withdrawOn 和 spawn_orphan 的 pidFile 写相对路径时，相对于 fakeAgent() 返回的 dir
export type Step =
  // 不写 id 是适配器自己说的话（警告、出错的原因），重放时没有
  | { do: 'message'; id?: string; parts: string[] }
  | {
      do: 'tool'
      id: string
      kind: string
      titles: string[]
      status?: 'completed' | 'failed' // 不写就一直在进行中；同一回合里再写一次同一个 id 只发更新
      command?: { command: string; cwd: string }
      diffs?: Diff[]
      wire?: Record<string, unknown>
    }
  | {
      do: 'permission'
      toolId?: string // 写了就得是本回合里的工具调用；不写是另起的，之前没有出现过
      title?: string // MCP 工具的审批不带标题
      withCommand?: boolean
      withdrawOn?: string // 回答到来之前这个文件出现了，就撤回审批；路径规则同 gate
      noWait?: boolean // 发出审批后不等回答，接着演
      wire?: Record<string, unknown>
      wireAround?: Record<string, unknown> // 同样，并进整个请求，在 toolCall 的外面
    }
  // 只供检查程序用。在剧本目录的 work 子目录里申请审批，批准后实际执行一种固定操作。
  | {
      do: 'perform'
      wireAround?: Record<string, unknown> // 和 permission 一样，操作本身仍然固定
      action:
        | 'approved'
        | 'cancelled'
        | 'rejected'
        | 'edit'
        | 'wrong-added'
        | 'wrong-changed'
        | 'sleep'
        | 'shell'
    }
  | { do: 'gate'; file: string } // 等到这个文件出现才往下走，测试靠它控制时机
  | { do: 'wait' } // 等到被取消
  | { do: 'ignore_cancel' } // 取消回合或把审批退回为 cancelled 都继续演，明确拒绝仍结束回合
  | { do: 'hang' }
  | { do: 'exit'; code: number }
  // 只有 CLI 没了：回合以 1001 的错误结束，说明里带着 CLI 的错误输出
  | { do: 'cli_gone'; exitCode: number | null; signal: string | null }
  // ownGroup：子进程另起进程组，并占着适配器的输出管道。holdOutput：留在组里，同样占着
  // toolId：是这个工具调用的命令，环境里有它的编号。由一个 shell 带着，在自己的进程组里，两个都不理 SIGTERM；
  // pidFile 里是子进程，它没了以后 shell 会写下 <pidFile>.next
  // speakOn：这个文件出现后，子进程往管道里写一段文字和一个审批请求（要同时占着管道）
  | {
      do: 'spawn_orphan'
      pidFile: string
      toolId?: string
      ownGroup?: boolean
      holdOutput?: boolean
      speakOn?: string
    }
  | { do: 'title'; title: string }
  | { do: 'usage'; used: number; size: number }
  // dataMessage 放在 data.message 里。真实适配器的回合失败时只有它，message 是固定的一句
  | { do: 'fail'; message?: string; details?: string; dataMessage?: string }
  | { do: 'set_option'; option: string; value: string } // agent 自己改了一项并推送整套
  | { do: 'after_turn'; steps: Step[] } // 回合的应答发出之后才演

/** 假 agent 收到的一条请求、通知或回答。回答的 method 和 params 是它回答的那个请求的 */
export type LogEntry = {
  pid: number
  // withdrawn：agent 撤回了自己发出的审批，method 和 params 是那个审批的
  kind: 'request' | 'notification' | 'response' | 'withdrawn' | 'reply'
  method: string
  /** 按用户消息演剧本时，收到 prompt 那一刻的全部选项 */
  offered?: FakeOption[]
  params?: unknown
  result?: unknown
  error?: unknown
}

const BIN = fileURLToPath(new URL('./bin.mjs', import.meta.url))

export async function fakeAgent(scenario: Scenario): Promise<{
  command: string[]
  env: Record<string, string>
  cliPath: string
  dir: string
  log(): Promise<LogEntry[]>
  cleanup(): Promise<void>
}> {
  const dir = await mkdtemp(join(tmpdir(), 'fake-agent-'))
  const scenarioPath = join(dir, 'scenario.json')
  const stateDir = join(dir, 'state')
  const cliPath = join(dir, 'fake-cli')
  await mkdir(stateDir)
  await writeFile(scenarioPath, JSON.stringify(scenario))
  const version = `codex-cli ${scenario.cliVersion ?? '0.200.0'}`
  await writeFile(cliPath, `#!/bin/sh\n[ "$1" = --version ] || exit 2\necho '${version}'\n`)
  await chmod(cliPath, 0o755)

  return {
    command: [process.execPath, BIN],
    env: { FAKE_AGENT_SCENARIO: scenarioPath, FAKE_AGENT_STATE: stateDir },
    cliPath,
    dir,
    async log() {
      await throwMistakes(stateDir)
      return readLines<LogEntry>(join(stateDir, 'log.jsonl'))
    },
    async cleanup() {
      // 剧本留下的子进程不能活过临时目录；都收拾完了才报剧本的错
      try {
        const orphans = await readLines<Orphan>(join(stateDir, 'orphans.jsonl'))
        if (orphans.length) await killOrphans(stateDir, orphans)
        await throwMistakes(stateDir)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

type Orphan = { token: string }

function ignoreMissing(error: NodeJS.ErrnoException): string {
  if (error.code === 'ENOENT') return ''
  throw error
}

async function readLines<T>(path: string): Promise<T[]> {
  const text = await readFile(path, 'utf8').catch(ignoreMissing)
  // 最后一行可能还没写完，不算
  return text
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as T)
}

async function throwMistakes(stateDir: string): Promise<void> {
  const mistakes = await readFile(join(stateDir, 'mistakes.log'), 'utf8').catch(ignoreMissing)
  if (mistakes) throw new Error(`fake-agent: ${mistakes.trim()}`)
}

// 进程号可能复用。等原进程退出即可，不等后来用了同一个号的进程。
function started(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (fields[0] !== 'Z' && fields[0] !== 'X') return fields[19]
  } catch {
    // 已经退出
  }
}

/** 一次清理只扫一遍。逐条异步读取全机进程，繁忙时清理会超过整个测试的时限。 */
async function killOrphans(dir: string, orphans: Orphan[]): Promise<void> {
  const tokens = new Set(orphans.map(({ token }) => token).filter(Boolean))
  const ours = new Map<number, string>()
  const matches = (pid: number) => {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
      return args.includes(dir) && args.some((arg) => tokens.has(arg))
    } catch {
      return false
    }
  }
  for (const name of await readdir('/proc')) {
    const pid = Number(name)
    if (!Number.isSafeInteger(pid) || pid <= 1 || !matches(pid)) continue
    const start = started(pid)
    // shell 和它启动的程序都要结束，发信号之前再核对一次归属。
    if (!start || !matches(pid) || started(pid) !== start) continue
    try {
      process.kill(pid, 'SIGKILL')
      ours.set(pid, start)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  for (const [pid, start] of ours) while (started(pid) === start) await sleep(5)
}
