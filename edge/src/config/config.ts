// 读 `config.json` 和 `credential`。报错和日志里只有文件和项的名字，没有值
import { constants, type Stats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createLogger, type Logger } from '../log.js'
import { isId } from '../store/files.js'

export interface EdgeConfig {
  home: string
  /** 没有结尾斜杠 */
  serverUrl: string
  machineId: string
  credential: string
  /** 默认 `['~']`，这里不展开 */
  allowedRoots: string[]
  /** 默认 false */
  insecure: boolean
  /** 默认 10，大于 0，最多 10080 */
  idleMinutes: number
  codex: { cliPath?: string; adapterCommand?: string[] }
}

const CONFIG = 'config.json'
const CREDENTIAL = 'credential'
/** 一周 */
const MAX_IDLE_MINUTES = 10_080

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

export const homeDir = (env: NodeJS.ProcessEnv): string =>
  resolve(env.NERVEAGENTS_HOME || join(homedir(), '.nerveagents'))

/** 原来的报错里有完整路径，只留错误代号 */
async function access<T>(file: string, what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ConfigError) throw error
    const { code } = error as NodeJS.ErrnoException
    throw new ConfigError(`${file}: cannot be ${what} (${code ?? 'unknown error'})`)
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // 原来的报错里引用了原文
    throw new ConfigError(`${CONFIG}: is not valid JSON`)
  }
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText)
const isCommand = (value: unknown): value is string[] => isTexts(value) && value.length > 0
const isSwitch = (value: unknown): value is boolean => typeof value === 'boolean'
const isMinutes = (value: unknown): value is number =>
  typeof value === 'number' && value > 0 && value <= MAX_IDLE_MINUTES

function check<T>(name: string, value: unknown, ok: (value: unknown) => value is T, must: string) {
  if (value === undefined) throw new ConfigError(`${CONFIG}: ${name} is missing`)
  if (!ok(value)) throw new ConfigError(`${CONFIG}: ${name} must be ${must}`)
  return value
}

/** 一组设置。不认识的名字记进 `unknown` */
function group(path: string, value: unknown, known: string[], unknown: string[]) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigError(`${CONFIG}: ${path ? `${path} must be` : 'is not'} an object`)
  }
  for (const name of Object.keys(value)) {
    if (!known.includes(name)) unknown.push(path ? `${path}.${name}` : name)
  }
  return value as Record<string, unknown>
}

export function serverAddress(value: unknown, insecure: boolean): string {
  const text = check('serverUrl', value, isText, 'a text')
  const refuse = (must: string) => new ConfigError(`${CONFIG}: serverUrl must ${must}`)
  if (!URL.canParse(text)) throw refuse('be an address such as https://center.example.com')
  const url = new URL(text)
  if (url.protocol !== 'https:' && !(insecure && url.protocol === 'http:')) {
    throw refuse('begin with https://, or with http:// if there is also "insecure": true')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw refuse('have no user name, password, query or fragment')
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

// 中途中断的接入可能在两个位置持有同一份私有文件。其他硬链接都不能读或改权限。
async function enrollmentLink(home: string, name: string, info: Stats) {
  if (info.nlink !== 2 || info.mode & 0o077) return false
  const staged = basename(home) === '.enroll'
  const directory = staged ? home : join(home, '.enroll')
  const parent = await lstat(directory)
  if (!parent.isDirectory() || parent.uid !== info.uid || parent.mode & 0o077) return false
  const other = await lstat(join(staged ? dirname(home) : directory, name))
  return other.isFile() && other.ino === info.ino && other.dev === info.dev
}

async function readLocal(home: string, name: string, log: Logger) {
  return access(name, 'read', async () => {
    const handle = await open(
      join(home, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const info = await handle.stat()
      if (
        !info.isFile() ||
        info.uid !== process.getuid!() ||
        (info.nlink !== 1 && !(await enrollmentLink(home, name, info)))
      ) {
        throw new ConfigError(`${name}: must be a regular file owned by this user, without links`)
      }
      if (name === CREDENTIAL && info.mode & 0o077) {
        await access(CREDENTIAL, 'made private', () => handle.chmod(0o600))
        log.warn('other users could access the credential, its mode is now 0600', {
          file: CREDENTIAL,
        })
      }
      return await handle.readFile('utf8')
    } finally {
      await handle.close()
    }
  })
}

async function readCredential(home: string, log: Logger): Promise<string> {
  const text = await readLocal(home, CREDENTIAL, log)
  const credential = text.trim()
  if (!/^\S+$/.test(credential)) {
    throw new ConfigError(`${CREDENTIAL}: must be one line with the credential`)
  }
  return credential
}

export async function loadConfig(home: string): Promise<EdgeConfig> {
  const log = createLogger()
  const json = parse(await readLocal(home, CONFIG, log))
  const unknown: string[] = []
  const settings = ['serverUrl', 'machineId', 'allowedRoots', 'insecure', 'idleMinutes', 'agents']
  const top = group('', json, settings, unknown)
  // 只有没写才用默认值，写成 null 不算没写
  const { allowedRoots = ['~'], insecure = false, idleMinutes = 10, agents = {} } = top
  const { codex = {} } = group('agents', agents, ['codex'], unknown)
  const { cliPath, adapterCommand } = group(
    'agents.codex',
    codex,
    ['cliPath', 'adapterCommand'],
    unknown,
  )
  const allowsHttp = check('insecure', insecure, isSwitch, 'true or false')
  const config = {
    home,
    serverUrl: serverAddress(top.serverUrl, allowsHttp),
    // 本机状态的目录用它当名字
    machineId: check('machineId', top.machineId, isId, '1 to 64 letters, digits, "-" and "_"'),
    allowedRoots: check('allowedRoots', allowedRoots, isTexts, 'a list of directories'),
    insecure: allowsHttp,
    idleMinutes: check(
      'idleMinutes',
      idleMinutes,
      isMinutes,
      `a number greater than 0 and at most ${MAX_IDLE_MINUTES}`,
    ),
    codex: {
      ...(cliPath !== undefined && {
        cliPath: check('agents.codex.cliPath', cliPath, isText, 'a path'),
      }),
      ...(adapterCommand !== undefined && {
        adapterCommand: check(
          'agents.codex.adapterCommand',
          adapterCommand,
          isCommand,
          'a list with the program and its arguments',
        ),
      }),
    },
  }
  // 未知项的名字也可能包含凭证或账号。
  if (unknown.length > 0) {
    log.warn('unknown settings are ignored', { file: CONFIG, count: unknown.length })
  }
  return { ...config, credential: await readCredential(home, log) }
}
