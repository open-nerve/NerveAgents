import { accessSync, constants, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, join, resolve } from 'node:path'
import process from 'node:process'
import type { AgentProfile } from '../driver/types.js'

const ADAPTER = '@agentclientprotocol/codex-acp'
const VERIFIED_CLI_VERSION = '0.179.0'

const require = createRequire(import.meta.url)

function findInPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const path = resolve(join(dir, name))
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {
      // 这个目录里没有，看下一个
    }
  }
  return undefined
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
  return {
    kind: 'codex',
    cliPath: cfg.cliPath ?? findInPath('codex') ?? 'codex',
    adapterCommand: cfg.adapterCommand ?? [process.execPath, require.resolve(ADAPTER)],
    cliPathEnv: 'CODEX_PATH',
    toolCallEnv: 'CODEX_TOOL_CALL_ID',
    env: {},
    minCliVersion: minimumCliVersion(),
    verifiedCliVersion: VERIFIED_CLI_VERSION,
    // /status 的回答里有账号邮箱；/logout 让整台机器的 CLI 退出登录
    blockedCommands: ['status', 'logout'],
  }
}
