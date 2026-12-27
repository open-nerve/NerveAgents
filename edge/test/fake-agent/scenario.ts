// 假 agent 的剧本类型和启动准备。真正演剧本的是同目录的 bin.mjs
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export type FakeOption = {
  id: string
  name: string
  category: string
  currentValue: string
  options: { value: string; name: string; description?: string }[]
}

export type Diff = { path: string; oldText: string | null; newText: string }

export type Scenario = {
  cliVersion?: string // 默认 '0.200.0'，由假的 CLI 报出
  auth?: { state: 'authenticated' | 'unauthenticated'; plan?: string } // 默认已登录；状态在 initialize 之后才推
  options?: FakeOption[] // 默认 model、thought_level、mode 各一项，编号故意和 Codex 不同
  linkedReset?: { when: { option: string; value: string }; drop: string } // 改成某个值后，另一项消失
  turns?: Step[][] // 第 n 条消息演第 n 段；演完了就只回一句话
  startup?: 'hang' | 'exit' // initialize 不应答，或立即退出
}

// gate 的 file 和 spawn_orphan 的 pidFile 写相对路径时，相对于 fakeAgent() 返回的 dir
export type Step =
  | { do: 'message'; id: string; parts: string[] }
  | {
      do: 'tool'
      id: string
      kind: string
      titles: string[]
      status?: 'completed' | 'failed' // 不写就一直在进行中；同一回合里再写一次同一个 id 只发更新
      command?: { command: string; cwd: string }
      diffs?: Diff[]
    }
  | { do: 'permission'; toolId: string; title: string; withCommand?: boolean }
  | { do: 'gate'; file: string } // 等到这个文件出现才往下走，测试靠它控制时机
  | { do: 'wait' } // 等到被取消
  | { do: 'ignore_cancel' }
  | { do: 'hang' }
  | { do: 'exit'; code: number }
  | { do: 'spawn_orphan'; pidFile: string }
  | { do: 'title'; title: string }
  | { do: 'usage'; used: number; size: number }
  | { do: 'fail'; message: string }

/** 假 agent 收到的一条请求、通知或回答。回答的 method 和 params 是它回答的那个请求的 */
export type LogEntry = {
  pid: number
  kind: 'request' | 'notification' | 'response'
  method: string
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
      const text = await readFile(join(stateDir, 'log.jsonl'), 'utf8').catch(ignoreMissing)
      // 最后一行可能还没写完，不算
      return text
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as LogEntry)
    },
    async cleanup() {
      // 测试失败时兜底：剧本留下的子进程不能活过临时目录
      for (const step of (scenario.turns ?? []).flat()) {
        if (step.do === 'spawn_orphan') await killOrphan(resolve(dir, step.pidFile))
      }
      await rm(dir, { recursive: true, force: true })
    },
  }
}

function ignoreMissing(error: NodeJS.ErrnoException): string {
  if (error.code === 'ENOENT') return ''
  throw error
}

async function killOrphan(pidFile: string): Promise<void> {
  const pid = Number(await readFile(pidFile, 'utf8').catch(ignoreMissing))
  if (!pid) return
  // 核对命令行里带着这个 pidFile，避免杀到复用了同一进程号的别人
  const isOurs = async () =>
    (await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')).split('\0').includes(pidFile)
  if (!(await isOurs())) return
  process.kill(pid, 'SIGKILL')
  while (await isOurs()) await sleep(5)
}
