// 适配器没了以后，它起的命令可能还在跑：真实的构建和测试在自己的会话和进程组里，结束适配器够不着它们。
// 靠环境变量里的编号找出来结束。这里只认识 /proc 和信号，不认识 ACP
import { readdirSync, readFileSync, statSync } from 'node:fs'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'

const SIGNALS = [
  ['SIGTERM', 3000],
  ['SIGKILL', 5000],
] as const
// 再找一遍的间隔从短的开始，逐次加倍到长的
const FIRST_PAUSE_MS = 20
const LAST_PAUSE_MS = 200

type Found = { pid: number; parent: number; start: string }

/** 活着的进程。`start` 和进程号一起才认得出是同一个。已经结束、只是没人回收的不算 */
function look(pid: number): Found | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1')
    // 第二项是程序名，里面可能有空格和括号，从最后一个右括号往后数
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (fields[0] === 'Z' || fields[0] === 'X') return undefined
    return { pid, parent: Number(fields[1]), start: fields[19] ?? '' }
  } catch {
    return undefined
  }
}

/** 它的环境里有没有其中一条。环境里有用户的密钥：只比较，什么都不留 */
function carries(pid: number, entries: ReadonlySet<string>): boolean {
  try {
    if (statSync(`/proc/${pid}`).uid !== process.geteuid?.()) return false
    const environment = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
    return environment.some((entry) => entries.has(entry))
  } catch {
    // 刚好没了，或者不许我们看
    return false
  }
}

/** 找一遍，父进程排在它的子进程前面 */
function search(entries: ReadonlySet<string>): Found[] {
  const found = new Map<number, Found>()
  for (const name of readdirSync('/proc')) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
    const one = carries(pid, entries) && look(pid)
    if (one) found.set(pid, one)
  }
  const depth = ({ parent }: Found) => {
    let steps = 0
    // 找的时候进程一直在变，万一绕成了圈也要停下
    for (let up = found.get(parent); up && steps < found.size; up = found.get(up.parent)) steps++
    return steps
  }
  return [...found.values()].sort((a, b) => depth(a) - depth(b))
}

/**
 * 结束环境里有 `variable`、值是 `values` 之一的进程，都没了才返回。先 SIGTERM，3 秒后 SIGKILL，
 * 再过 5 秒就不等了。返回还剩几个
 */
export async function endLeftovers(variable: string, values: Iterable<string>): Promise<number> {
  const entries = new Set(Array.from(values, (value) => `${variable}=${value}`))
  /** 发过信号的，真的没了才去掉：正在结束的进程先没了环境，找不到不等于没了 */
  const told = new Map<number, { start: string; signal: string }>()

  /** 找一遍，新找到的发信号，返回还剩几个 */
  const round = (signal: NodeJS.Signals): number => {
    for (const { pid, start } of search(entries)) {
      const last = told.get(pid)
      // 有的程序收到第二次就不收拾了，同一个信号只发一次
      if (last?.start === start && last.signal === signal) continue
      // 父进程先收到信号，这个可能已经没了，进程号归了别人
      if (!carries(pid, entries)) continue
      told.set(pid, { start, signal })
      try {
        process.kill(pid, signal)
      } catch {
        // 刚好没了
      }
    }
    for (const [pid, { start }] of told) if (look(pid)?.start !== start) told.delete(pid)
    return told.size
  }

  // 正在换成别的程序的进程，有一瞬间读不到环境。连着两遍都没有才算没有
  let clear = false
  for (const [signal, grace] of SIGNALS) {
    const deadline = performance.now() + grace
    let pause = FIRST_PAUSE_MS
    do {
      const left = round(signal)
      if (left === 0 && clear) return 0
      clear = left === 0
      await sleep(pause)
      pause = Math.min(pause * 2, LAST_PAUSE_MS)
    } while (performance.now() < deadline)
  }
  return round('SIGKILL')
}
