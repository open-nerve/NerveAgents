// 机器上的 CLI 装没装、什么版本、登没登录
import { homedir } from 'node:os'
import { methods } from '@agentclientprotocol/sdk'
import type { AgentStatus } from '@nerveagents/protocol'
import type { AgentProfile } from '../types.js'
import { isTooOld, readCli } from '../version.js'
import type { Background } from './background.js'
import { AdapterConnection } from './connection.js'
import { isRecord } from './translate.js'

export const SIGN_IN_TIMEOUT_MS = 10_000

type SignIn = { signedIn?: boolean; plan?: string }

/** 只取是否登录和套餐名；账号里的邮箱不带出来。还不知道时返回 undefined */
function signInOf(status: unknown): SignIn | undefined {
  if (!isRecord(status)) return undefined
  if (status.state === 'unauthenticated') return { signedIn: false }
  if (status.state !== 'authenticated' && status.state !== 'not_required') return undefined
  const accounts: unknown[] = Array.isArray(status.accounts) ? status.accounts : []
  const active = accounts.filter(isRecord).find((account) => account.active === true)
  const plan = active?.label
  const shown = typeof plan === 'string' && plan !== '' && !plan.includes('@')
  return { signedIn: true, ...(shown && { plan }) }
}

/** 起一个适配器问登录状态，问完在后台收拾。问不到（起不来、报错、超时）就什么都不报 */
async function signIn(
  profile: AgentProfile,
  timeoutMs: number,
  background: Background,
): Promise<SignIn> {
  let pushed: (status: SignIn) => void = () => {}
  const push = new Promise<SignIn>((resolve) => (pushed = resolve))
  let connection: AdapterConnection | undefined
  let timer: NodeJS.Timeout | undefined
  try {
    // 连接一建立就听着推送，先于查询
    const link = new AdapterConnection(profile, homedir(), {
      authStatus: (status) => {
        const known = signInOf(status)
        if (known) pushed(known)
      },
    })
    connection = link
    const ask = async (): Promise<SignIn> => {
      await link.initialize()
      const answer = signInOf(await link.agent.request(methods.agent.auth.status, {}))
      if (answer) return answer
      const gone = new Promise<SignIn>((resolve) => {
        if (link.signal.aborted) resolve({})
        link.signal.addEventListener('abort', () => resolve({}))
      })
      return Promise.race([push, gone])
    }
    const late = new Promise<SignIn>((resolve) => (timer = setTimeout(resolve, timeoutMs, {})))
    return await Promise.race([ask(), late])
  } catch {
    return {}
  } finally {
    clearTimeout(timer)
    if (connection) background.cleanUp(connection.close())
  }
}

export async function detectAgent(
  profile: AgentProfile,
  limits: { versionMs: number; signInMs: number },
  background: Background,
): Promise<AgentStatus> {
  const cli = await readCli(profile, limits.versionMs)
  const status: AgentStatus = {
    kind: profile.kind,
    ...cli,
    minVersion: profile.minCliVersion,
    verifiedVersion: profile.verifiedCliVersion,
  }
  if (!cli.installed || isTooOld(cli, profile)) return status
  return { ...status, ...(await signIn(profile, limits.signInMs, background)) }
}
