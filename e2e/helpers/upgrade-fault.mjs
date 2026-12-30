// 仅 --import 到首版 upgrade 或被它选中的新版 run。保留实际下载、程序选择和两把锁。
import { once } from 'node:events'
import { appendFileSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { Server, Socket } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers'

const { HOME: root, NERVEAGENTS_HOME: home, FAULT: fault, OLD_RELEASE: old } = process.env
const mark = (event) => appendFileSync(join(root, 'events'), event + '\n')
if (process.argv[2] === 'upgrade') {
  const end = Socket.prototype.end
  Socket.prototype.end = function (data, ...args) {
    if (data === '!') writeFileSync(join(root, 'stop-at'), process.hrtime.bigint().toString())
    return end.call(this, data, ...args)
  }
  let retired = false
  const { rename, open } = fs
  fs.rename = async (from, to) => {
    if (from !== join(home, old)) return rename(from, to)
    if (fault === 'before-retire') {
      mark('before-retire')
      process.exit(97)
    }
    await rename(from, to)
    retired = true
  }
  fs.open = async (path, ...options) => {
    const file = await open(path, ...options)
    if (retired && path === join(home, 'releases') && fault === 'sync-retire') {
      file.sync = async () => {
        mark('sync-retire')
        throw new Error('simulated directory sync failure')
      }
    }
    return file
  }
} else if (process.argv[2] === 'run') {
  let stopped = false
  let ready = false
  const write = fs.writeFile
  fs.writeFile = async (path, data, options) => {
    if (fault === 'not-ready' && path.endsWith('/v2/spool/live.jsonl')) {
      mark('blocked')
      if (!options.signal.aborted) await once(options.signal, 'abort')
      options.signal.throwIfAborted()
    }
    return write(path, data, options)
  }
  const listen = Socket.prototype.once
  Socket.prototype.once = function (event, handler) {
    if (event !== 'data') return listen.call(this, event, handler)
    return listen.call(this, event, function (data) {
      if (data.toString() === '!') {
        mark('stop')
        if (fault === 'busy') return this.end('busy')
        // 模拟卡在收到停止命令后，答复和释放运行锁前的磁盘等待。
        if (fault === 'late-reply')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2600)
      }
      return handler.call(this, data)
    })
  }
  const end = Socket.prototype.end
  Socket.prototype.end = function (data, ...args) {
    if (typeof data === 'string' && data.includes('"awaitingActivation":true')) {
      if (!ready) mark('ready ' + JSON.parse(data).waitingRecords)
      ready = true
      if (fault === 'truncated') data = data.slice(0, 8)
      if (['mismatch', 'busy', 'late-reply', 'late-unlock'].includes(fault))
        data = JSON.stringify({ ...JSON.parse(data), version: '0.0.0' })
    } else if (data === 'stopping') {
      stopped = true
      mark('stopping')
    }
    return end.call(this, data, ...args)
  }
  const close = Server.prototype.close
  Server.prototype.close = function (...args) {
    // 只延迟释放运行锁。普通状态通道仍能正常完成答复。
    if (fault === 'late-unlock' && stopped && String(this.address()).includes('-run-')) {
      mark('holding-lock')
      setTimeout(() => close.apply(this, args), 41800)
      return this
    }
    return close.apply(this, args)
  }
}
syncBuiltinESMExports()
