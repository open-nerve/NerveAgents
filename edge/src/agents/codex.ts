import { accessSync, constants, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, isAbsolute, sep } from 'node:path'
import process from 'node:process'
import type { AgentProfile } from '../driver/types.js'

const ADAPTER = '@agentclientprotocol/codex-acp'
const VERIFIED_CLI_VERSION = '0.179.0'

const require = createRequire(import.meta.url)

/** 只补前缀，保留链接后面的 `..`。PATH 里的空项也指启动目录。 */
function absolute(path: string): string {
  if (!path || path === '.') return process.cwd()
  return isAbsolute(path) ? path : `${process.cwd()}/${path}`
}

/** 版本检查在启动目录里，适配器在项目里。两边必须用同一个程序，不能到项目里找同名文件。 */
function executable(name: string, dirs: string[]): string {
  if (name.includes(sep)) return absolute(name)
  for (const dir of dirs) {
    const path = `${dir}/${name}`
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {
      // 这个目录里没有，看下一个
    }
  }
  // 还没安装，之后的检测照样能发现它。
  return name
}

/** 适配器自己声明的最低 CLI 版本 */
function minimumCliVersion(): string {
  const manifest: unknown = require(`${ADAPTER}/package.json`)
  if (
    typeof manifest === 'object' &&
    manifest !== null &&
    'minimumCodexVersion' in manifest &&
    typeof manifest.minimumCodexVersion === 'string'
  ) {
    return manifest.minimumCodexVersion
  }
  throw new Error(`${ADAPTER} does not declare minimumCodexVersion`)
}

export function codexProfile(cfg: { cliPath?: string; adapterCommand?: string[] }): AgentProfile {
  // 脚本的解释器也用同一份 PATH。含冒号的目录不能写回，否则会拆出新的相对路径。
  // 没有可用的目录也不能留空，空的 PATH 又会去项目里找。
  const dirs = (process.env.PATH ?? '/usr/bin:/bin')
    .split(delimiter)
    .map(absolute)
    .filter((dir) => !dir.includes(delimiter))
  return {
    kind: 'codex',
    cliPath: executable(cfg.cliPath ?? 'codex', dirs),
    adapterCommand: cfg.adapterCommand
      ? cfg.adapterCommand.map((arg, i) => (i === 0 ? executable(arg, dirs) : arg))
      : [process.execPath, require.resolve(ADAPTER)],
    cliPathEnv: 'CODEX_PATH',
    toolCallEnv: 'CODEX_TOOL_CALL_ID',
    env: { PATH: dirs.join(delimiter) || '/dev/null' },
    minCliVersion: minimumCliVersion(),
    verifiedCliVersion: VERIFIED_CLI_VERSION,
    // /status 的回答里有账号邮箱；/logout 让整台机器的 CLI 退出登录
    blockedCommands: ['status', 'logout'],
  }
}
