import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { readStatus } from '../../edge/src/service/status.js'

interface Input {
  home: string
  cert: string
  command: string
  proxyUrl: string
  agent: { scenario: string; state: string }
}

const agentProgram = fileURLToPath(new URL('../../edge/test/fake-agent/bin.mjs', import.meta.url))

// 不继承开发机的环境，即使替身损坏也找不到真正的 CLI、systemctl 和 loginctl。
async function environment({ home, cert }: Input) {
  const bin = join(home, 'bin')
  const codex = join(home, 'codex')
  await mkdir(bin)
  await mkdir(codex)
  for (const name of [
    'sh',
    'uname',
    'curl',
    'mktemp',
    'rm',
    'mkdir',
    'tar',
    'gzip',
    'sha256sum',
    'cmp',
    'awk',
  ]) {
    await symlink('/usr/bin/' + name, join(bin, name))
  }
  await symlink(process.execPath, join(bin, 'node'))
  for (const name of ['codex.mjs', 'service.sh']) {
    await copyFile(new URL('./fixtures/' + name, import.meta.url), join(bin, name))
    await chmod(join(bin, name), 0o700)
  }
  await symlink('codex.mjs', join(bin, 'codex'))
  for (const name of ['systemctl', 'loginctl']) await symlink('service.sh', join(bin, name))
  return {
    HOME: home,
    TMPDIR: home,
    PATH: bin,
    CODEX_HOME: codex,
    XDG_CONFIG_HOME: join(home, '.config'),
    NERVEAGENTS_HOME: join(home, 'edge'),
    CURL_CA_BUNDLE: cert,
    NODE_EXTRA_CA_CERTS: cert,
  }
}

// 安装和边缘各有自己的进程组。只有子进程还在时才给这个组发信号。
// 父进程因信号直接退出时也收回本次测试启动的程序。
function launch(file: string, args: string[], env: NodeJS.ProcessEnv, input?: string) {
  const child = spawn(file, args, {
    env,
    cwd: env.HOME,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  const exited = new Promise<boolean>((resolve) => {
    child.once('error', () => resolve(false))
    child.once('exit', (code) => resolve(code === 0))
  })
  child.stdin.on('error', () => {}) // 命令提前退出，检查它的退出码
  child.stdin.end(input)
  const done = () => !child.pid || child.exitCode !== null || child.signalCode !== null
  function kill() {
    if (!child.pid || done()) return
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      /* 刚好已经结束 */
    }
  }
  process.prependOnceListener('exit', kill)
  void exited.then(() => process.off('exit', kill))
  async function force() {
    kill()
    await Promise.race([exited, sleep(3000, false, { ref: false })])
  }
  async function end() {
    if (
      !done() &&
      child.kill('SIGTERM') &&
      (await Promise.race([exited, sleep(40000, false, { ref: false })]))
    )
      return
    await force()
    throw new Error('The installed edge did not stop normally.')
  }
  let stopped: Promise<void> | undefined
  return {
    exited,
    done,
    force,
    stop: () => (stopped ??= end()),
    memory: async () => {
      const hwm = /VmHWM:\s+(\d+)/.exec(await readFile(`/proc/${child.pid}/status`, 'utf8'))
      if (!hwm) throw new Error('Missing peak memory')
      return Number(hwm[1])
    },
  }
}

// 保留网页接入时保存的机器编号、凭证、CLI 和子路径。只有边缘连接走故障代理。
async function start(input: Input, env: Awaited<ReturnType<typeof environment>>) {
  const file = join(env.NERVEAGENTS_HOME, 'config.json')
  const config = JSON.parse(await readFile(file, 'utf8')) as {
    serverUrl: string
    agents: { codex: { cliPath: string; adapterCommand?: string[] } }
  }
  const proxy = new URL(input.proxyUrl)
  const source = new URL(config.serverUrl)
  source.port = proxy.port
  if (
    proxy.protocol !== 'https:' ||
    source.href !== proxy.href ||
    config.agents.codex.cliPath !== join(env.PATH, 'codex')
  )
    throw new Error('Unexpected enrollment settings.')
  config.serverUrl = input.proxyUrl
  config.agents.codex.adapterCommand = [process.execPath, agentProgram]
  await writeFile(file, JSON.stringify(config))
  return runInstalled(input.agent, env)
}

function runInstalled(agent: Input['agent'], env: Awaited<ReturnType<typeof environment>>) {
  return launch(process.execPath, [join(env.NERVEAGENTS_HOME, 'bin', 'nerveagents-edge'), 'run'], {
    ...env,
    FAKE_AGENT_SCENARIO: agent.scenario,
    FAKE_AGENT_STATE: agent.state,
  })
}

export async function install(input: Input) {
  let installer: ReturnType<typeof launch> | undefined
  let edge: ReturnType<typeof launch> | undefined
  let step = 'prepare the private test environment'
  try {
    const env = await environment(input)
    step = 'run the installation command'
    // 安装命令有一次性接入码，不能放进参数、错误或测试报告。
    installer = launch('/bin/sh', [], env, input.command + '\n')
    const deadline = performance.now() + 60000
    while (!existsSync(join(input.home, 'enable'))) {
      if (installer.done() || performance.now() >= deadline) throw new Error()
      await sleep(40)
    }
    // install-service 正在等实际进程回答状态查询，不能等安装脚本结束了才启动。
    step = 'start the installed edge'
    edge = await start(input, env)
    const ready = await Promise.race([
      installer.exited,
      edge.exited.then(() => false),
      sleep(20000, false, { ref: false }),
    ])
    if (!ready || edge.done()) throw new Error()
    return {
      exited: edge.exited,
      upgrade: () =>
        launch(
          process.execPath,
          [join(env.NERVEAGENTS_HOME, 'bin', 'nerveagents-edge'), 'upgrade'],
          env,
        ),
      restart: () => runInstalled(input.agent, env),
      stop: edge.stop,
      memory: edge.memory,
      status: () => readStatus(env.NERVEAGENTS_HOME),
    }
  } catch {
    await Promise.allSettled([installer?.force(), edge?.stop()])
    throw new Error('Could not ' + step + '.')
  }
}
