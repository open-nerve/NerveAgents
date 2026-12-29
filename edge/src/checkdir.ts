// 用户在网页上填的目录能不能用。允许范围在本机的配置里，中心也不能越过。
// 这里不碰任何一个目录，都由 `checkdir-child.ts` 去看：网络盘断了的话，碰一下就卡住一个访问文件的
// 线程，一共只有四个，卡满了整个程序都停下。路径里有用户写的字，报错里不能带
import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import type { Answer, Question } from './checkdir-child.js'
import { EdgeError } from './errors.js'

const LIMIT_MS = 10_000

/** 测试直接运行源码；打包以后两个文件也在一起 */
const CHILD = fileURLToPath(
  new URL(`./checkdir-child.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url),
)

const REASONS = {
  dir_not_allowed: 'the directory is outside the allowed range, or this user cannot enter it',
  dir_not_found: 'the directory does not exist',
  dir_not_a_directory: 'this is not a directory',
  dir_not_responding: 'the directory does not respond, its network drive may be disconnected',
}

const refused = (code: keyof typeof REASONS) => new EdgeError(code, REASONS[code])

const failed = () => new EdgeError('internal', 'the directory could not be checked')

/** 返回真实路径。检查之后目录还可能变，这里管不了 */
export async function checkDir(
  path: string,
  allowedRoots: string[],
  /** 测试用 */
  { limitMs = LIMIT_MS, command = [process.execPath, CHILD] } = {},
): Promise<{ resolvedPath: string }> {
  const output = await ask({ path, allowedRoots, home: homedir() }, command, limitMs)
  const answer = parse(output)
  if ('code' in answer) throw refused(answer.code)
  return answer
}

function parse(output: string): Answer {
  try {
    const { resolvedPath, code } = JSON.parse(output) as Record<string, unknown>
    if (typeof resolvedPath === 'string' && isAbsolute(resolvedPath)) return { resolvedPath }
    if (code === 'dir_not_found' || code === 'dir_not_a_directory' || code === 'dir_not_allowed') {
      return { code }
    }
  } catch {
    // 不是 JSON，和内容不对一样
  }
  throw failed()
}

/** 起一个进程，返回它答的一行。不管它答没答，最后都杀掉，不等它真的结束 */
function ask(question: Question, [file = '', ...args]: string[], limitMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(file, args, {
        cwd: '/',
        // 每一项允许范围可能各卡住一个线程，再给要检查的目录留一个
        env: { UV_THREADPOOL_SIZE: String(question.allowedRoots.length + 1) },
        // 在终端里按 Ctrl+C 时不跟着结束
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      return reject(failed())
    }
    const end = (settle: () => void) => {
      settle()
      clearTimeout(timer)
      child.kill('SIGKILL')
      // 卡在系统里的进程可能杀不掉，不能让它拖着我们退不出去
      child.unref()
      child.stdin?.destroy()
      child.stdout?.destroy()
    }
    const timer = setTimeout(() => end(() => reject(refused('dir_not_responding'))), limitMs)
    const fail = () => end(() => reject(failed()))
    child.on('error', fail).on('close', fail)
    let output = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk
      if (output.endsWith('\n')) end(() => resolve(output))
    })
    // 它已经没了的话，上面会知道
    child.stdin?.on('error', () => {}).write(`${JSON.stringify(question)}\n`)
  })
}
