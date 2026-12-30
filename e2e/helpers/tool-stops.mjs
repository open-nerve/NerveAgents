import { URL } from 'node:url'
// 仅由测试子进程 --import。到达指定文件操作时停自己，父进程先查两端，再杀掉这个子进程。
// 不替代写操作，也不读取执行次数、配置或审批内容。
import fs from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import process from 'node:process'

const cut = new URL(import.meta.url).searchParams.get('cut')
const home = process.env.NERVEAGENTS_HOME
const rename = fs.rename,
  remove = fs.rm
let stopping = false
let ending

function reached(action, side) {
  if (!stopping && cut === action + '-' + side) {
    stopping = true
    writeFileSync(join(home, '.stopped'), cut)
    process.kill(process.pid, 'SIGSTOP')
  }
}

async function point(from, to) {
  if (!to.startsWith(home + '/machines/')) return []
  if (to.includes('/turns/') && to.endsWith('.json')) {
    const mark = JSON.parse(await fs.readFile(from, 'utf8'))
    const state = mark.tracking?.delivery
    if (state === 'delivered') {
      // 此时调用已交给驱动，独立观察者控制假 agent 是否留下了原生证据。
      reached('receive', 'after')
      reached('native', 'before')
      reached('native', 'after')
    }
    return [state]
  }
  if (!to.includes('/spool/')) return []
  if (to.endsWith('.txn')) {
    const { state } = JSON.parse(await fs.readFile(from, 'utf8'))
    if (state.work?.adding) {
      if (state.work.adding.kind === 'turn_end') {
        if (cut === 'full') {
          writeFileSync(join(home, '.full'), 'turn_end')
          throw Object.assign(new Error('test capacity reached'), { code: 'ENOSPC' })
        }
        ending = state.work.adding.seq
        reached('end', 'before')
      }
      if (state.work.adding.seq === 1) return ['reserve']
      return []
    }
    if (ending !== undefined && state.log?.through === ending) {
      ending = undefined
      return ['end']
    }
    if (state.work?.receiving) return ['reject']
    if (state.rejected?.length) reached('cancel', 'after')
    if (state.ackedSeq > 0) {
      reached('ack', 'after')
      return ['save']
    }
    if (state.log?.through === 1 && state.ackedSeq === 0) reached('send', 'before')
  }
  if (to.endsWith('.progress')) return ['progress']
  if (to.endsWith('.jsonl')) {
    const lines = (await fs.readFile(from, 'utf8')).trimEnd().split('\n')
    if (lines.length === 1 && JSON.parse(lines[0]).next > 1) return ['clear']
    if (lines.length === 2 && JSON.parse(lines[1]).seq === 1) return ['queue']
  }
  return []
}

fs.rename = async (from, to) => {
  const actions = await point(from, to)
  for (const action of actions) reached(action, 'before')
  await rename(from, to)
  for (const action of actions) reached(action, 'after')
  if (actions.includes('attempting')) reached('receive', 'before')
  if (actions.includes('reject')) reached('cancel', 'before')
}
fs.rm = async (path, options) => {
  const mark =
    path.startsWith(home + '/machines/') && path.includes('/turns/') && path.endsWith('.json')
  if (mark) reached('forget', 'before')
  await remove(path, options)
  if (mark) reached('forget', 'after')
}
syncBuiltinESMExports()
