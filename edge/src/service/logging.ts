import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createLogger, type Fields, type Logger } from '../log.js'
import type { LocalStatus } from './status.js'

const bytes = 10 * 1024 * 1024
const files = 5
const name = (index: number) => (index ? 'edge.log.' + index : 'edge.log')
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK
type Diagnostics = Pick<LocalStatus, 'logError' | 'lastError' | 'storageIssue'>

function checked(fd: number) {
  const info = fstatSync(fd)
  if (!info.isFile() || info.uid !== process.getuid!() || info.nlink !== 1)
    throw new Error('not a private log file')
  return info
}

function rotate(home: string) {
  for (let index = files - 2; index >= 0; index--) {
    const source = join(home, name(index))
    const target = join(home, name(index + 1))
    const info = lstatSync(source, { throwIfNoEntry: false })
    if (!info) continue
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!())
      throw new Error('unsafe log file')
    renameSync(source, target)
  }
}

// 每次以磁盘上实际的字节数为准。上次写到一半就断电或磁盘满了，要先另起一行。
function append(home: string, line: string) {
  const path = join(home, name(0))
  const fd = openSync(
    path,
    flags | constants.O_CREAT | constants.O_RDWR | constants.O_APPEND,
    0o600,
  )
  try {
    const { size, mode } = checked(fd)
    if (mode & 0o077) fchmodSync(fd, 0o600)
    if (size) {
      const last = Buffer.alloc(1)
      readSync(fd, last, 0, 1, size - 1)
      if (last[0] !== 10) line = '\n' + line
    }
    if (size + Buffer.byteLength(line) <= bytes) {
      writeFileSync(fd, line)
      return
    }
  } finally {
    closeSync(fd)
  }
  rotate(home)
  writeFileSync(path, line.trimStart(), { flag: 'wx', mode: 0o600 })
}

// 日志中的说明都是程序自己的话。字段只允许诊断所需的种类、代号和数量。
const known = new Set([
  'error',
  'stack',
  'signal',
  'version',
  'count',
  'spool',
  'commands',
  'turns',
  'step',
  'code',
  'event',
  'commandId',
  'sessionId',
  'turnId',
  'kind',
  'reason',
  'type',
  'state',
  'times',
  'problem',
  'agent',
  'ackedSeq',
  'sent',
  'messages',
  'durationMs',
])

export function serviceLog(home: string, stderr: (line: string) => void) {
  const diagnostics: Diagnostics = {}
  const write = createLogger((line) => {
    try {
      append(home, line)
      delete diagnostics.logError
    } catch {
      if (!diagnostics.logError)
        stderr('Cannot write edge.log. Check free space and permissions.\n')
      diagnostics.logError = true
    }
    stderr(line)
  })
  const at =
    (level: keyof Logger) =>
    (message: string, fields: Fields = {}) => {
      const filtered = Object.fromEntries(Object.entries(fields).filter(([key]) => known.has(key)))
      const code = filtered.code
      if (code === 'storage_error' || code === 'spool_full') diagnostics.storageIssue = code
      if (level !== 'info') {
        diagnostics.lastError =
          new Date().toISOString() + ' ' + message + (code ? ' (' + code + ')' : '')
      }
      write[level](message, filtered)
    }
  return {
    log: { info: at('info'), warn: at('warn'), error: at('error') },
    diagnostics: () => ({ ...diagnostics }),
  }
}

/** 最后 100 条完整日志。按从新到旧的顺序读取，文件残缺时丢弃不完整的行。 */
export function recentLogs(home: string): string[] {
  const lines: string[] = []
  for (let index = 0; index < files && lines.length < 100; index++) {
    let fd
    try {
      fd = openSync(join(home, name(index)), flags | constants.O_RDONLY)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    try {
      const { size } = checked(fd)
      // 单文件最多 10 MiB。先在本文件中找足 100 条，不能因为单行很长跳到上一份。
      const data = Buffer.alloc(Math.min(size, bytes))
      const offset = size - data.length
      let count = 0
      while (count < data.length) {
        const n = readSync(fd, data, count, data.length - count, offset + count)
        if (n === 0) break
        count += n
      }
      // 从最后一个换行起回溯。按字节定位，再解码整条，避免切断多字节字符。
      let end = data.subarray(0, count).lastIndexOf(10)
      while (end > 0 && lines.length < 100) {
        const start = data.lastIndexOf(10, end - 1) + 1
        if (start === 0 && offset > 0) break
        const line = data.toString('utf8', start, end)
        end = start - 1
        if (!line) continue
        try {
          const entry = JSON.parse(line) as Record<string, unknown>
          if (
            typeof entry.time === 'string' &&
            typeof entry.message === 'string' &&
            typeof entry.level === 'string'
          )
            lines.push(line)
        } catch {
          // 跳过损坏的行，包括多次写失败后留下的残片
        }
      }
    } finally {
      closeSync(fd)
    }
  }
  return lines.reverse()
}

/** 服务启动失败时终端看不到 stderr。只在自己的安装目录里保留已经脱敏的原因。 */
export function rememberFailure(home: string, message: string) {
  try {
    const info = lstatSync(home)
    if (!info.isDirectory() || info.uid !== process.getuid!() || info.mode & 0o002) return
    createLogger((line) => append(home, line)).error(
      'Cannot start: ' + message.replaceAll('\n', ' '),
    )
  } catch {
    // 配置目录或日志本身也可能写不进去。原始提示仍然会交给 stderr。
  }
}

export function lastFailure(home: string): string {
  try {
    const last = recentLogs(home).at(-1)
    if (!last) return ''
    const line = JSON.parse(last) as { level: string; time: string; message: string }
    return line.level === 'error' ? `Last error: ${line.time} ${line.message}\n` : ''
  } catch {
    return 'Cannot read edge.log. Check its permissions.\n'
  }
}
