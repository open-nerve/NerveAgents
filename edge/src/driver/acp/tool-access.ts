import { isDeepStrictEqual } from 'node:util'
import type { AgentStatus, ToolReaderCapability, ToolRef } from '@nerveagents/protocol'
import type { AgentProfile, ReadState, ReadTarget, ReadResult, ToolActivity } from '../types.js'
import { RetiredIds } from './tool-tracker.js'
import { parseVersion } from '../version.js'
import { HistoryReader, ReadError } from './history-reader.js'
import { checkedItem, historyTarget } from './tool-locator.js'
import { historyContent, RuntimeContent } from './tool-content.js'

type Profile = Pick<AgentProfile, 'cliPath' | 'env' | 'verifiedCliVersion'>
const capabilities = [
  { itemType: 'commandExecution', runtime: 'input_output', history: 'input_output' },
  { itemType: 'fileChange', runtime: 'changes', history: 'changes' },
  { itemType: 'mcpToolCall', runtime: 'input', history: 'result' },
] as const

function failure(reason: NonNullable<ReadResult['reason']>): ReadResult {
  return { ok: false, reason }
}

/** 每个驱动一份，所有执行会话共享片段上限。不得把目录响应或任何片段放进调用事件。 */
export class ToolAccess {
  readonly reader: HistoryReader
  private readonly content = new RuntimeContent()
  private readonly running = new Map<
    string,
    { cwd: string; ref: ToolRef; executionId: string; observed: boolean }
  >()
  private readonly revoked = new RetiredIds()
  private readonly reading = new Map<string, Set<AbortController>>()
  constructor(private readonly profile: Profile) {
    this.reader = new HistoryReader(profile)
  }
  async capabilities(status: AgentStatus, signal: AbortSignal): Promise<ToolReaderCapability[]> {
    const { version } = status
    if (
      !status.installed ||
      status.signedIn === false ||
      !version ||
      version !== this.profile.verifiedCliVersion
    )
      return []
    if (parseVersion(await this.reader.probe(signal)) !== version) return []
    return capabilities.map((cap) => ({ ...cap, driver: 'codex', format: 1, version }))
  }
  observe(row: ToolActivity, cwd: string, note?: Record<string, unknown>): ToolActivity {
    const { ref, callKey, summary } = row
    const cap = capabilities.find((c) => c.itemType === ref.itemType)
    if (
      !cap ||
      ref.state === 'conflict' ||
      ref.state === 'unavailable' ||
      this.revoked.has(callKey)
    ) {
      this.finish(callKey)
      return row
    }
    if (summary.status === 'running' || summary.status === 'pending') {
      const observed = this.running.get(callKey)?.observed ?? false
      this.running.set(callKey, {
        ref,
        cwd,
        executionId: row.executionId,
        observed: observed || !!note,
      })
      if (note) this.content.observe(row, note, observed)
    } else this.finish(callKey)
    return {
      ...row,
      summary: {
        ...summary,
        runtime: cap.runtime,
        history: summary.history === 'unsupported' ? 'unsupported' : cap.history,
      },
    }
  }
  finish(key: string) {
    this.running.delete(key)
    this.content.clear(key)
  }
  invalidate(key: string) {
    this.finish(key)
    this.revoked.add(key)
    for (const pending of this.reading.get(key) ?? []) pending.abort()
    // 重连/重启还会独立核对本机未确认的修正和持久引用版本。
  }
  check(ref: ToolRef, state: ReadTarget): ReadResult['reason'] {
    if (this.revoked.has(state.callKey)) return 'stale'
    const running = this.running.get(state.callKey)
    if (state.phase === 'history')
      return running ? 'stale' : historyTarget(ref) ? undefined : 'ambiguous'
    if (!running) return 'finished'
    if (
      !state.executionId ||
      running.executionId !== state.executionId ||
      running.cwd !== state.cwd ||
      !isDeepStrictEqual(running.ref, ref)
    )
      return 'stale'
  }
  async read(
    ref: ToolRef,
    state: ReadState,
    deadline: number,
    signal: AbortSignal,
  ): Promise<ReadResult> {
    const { callKey } = state
    if (this.revoked.has(callKey) || ref.state === 'conflict') return failure('stale')
    if (ref.driver !== 'codex' || ref.format !== 1 || ref.state === 'unavailable' || !ref.itemType)
      return failure('unavailable')
    const ms = Math.floor(deadline - Date.now())
    if (!Number.isFinite(ms) || ms <= 0) return failure('timeout')
    const controller = new AbortController()
    const reads = this.reading.get(callKey) ?? new Set()
    reads.add(controller)
    this.reading.set(callKey, reads)
    const until = AbortSignal.any([
      controller.signal,
      signal,
      AbortSignal.timeout(Math.min(ms, 8000)),
    ])
    const check = async () => {
      until.throwIfAborted()
      let abort!: () => void
      const stop = new Promise<never>((_, reject) => {
        abort = () => reject(new ReadError())
        until.addEventListener('abort', abort, { once: true })
      })
      try {
        if (!(await Promise.race([state.authorized(until), stop]))) throw new ReadError()
      } finally {
        until.removeEventListener('abort', abort)
      }
      until.throwIfAborted()
    }
    try {
      await check()
      const reason = this.check(ref, state)
      if (reason) return failure(reason)
      if (state.phase === 'runtime') {
        const detail = this.content.read(callKey)
        return detail ? { ok: true, detail } : failure('unavailable')
      }
      if (!historyTarget(ref)) return failure('ambiguous')
      const thread = await this.reader.open(ref.threadId, state.cwd, until)
      let item
      try {
        const response = await thread.item(ref.nativeTurnId, ref.itemId)
        if (Array.isArray(response.data) && !response.data.length) return failure('not_found')
        item = checkedItem(ref, response)
      } finally {
        await thread.close()
      }
      if (!item || ('cwd' in item && item.cwd !== state.cwd)) return failure('ambiguous')
      const detail = historyContent(item)
      await check()
      return detail ? { ok: true, detail } : failure('unavailable')
    } catch (error) {
      if (controller.signal.aborted) return failure('stale')
      if (until.aborted)
        return failure(
          until.reason instanceof Error && until.reason.name === 'TimeoutError'
            ? 'timeout'
            : 'cancelled',
        )
      return failure(error instanceof ReadError ? error.reason : 'unavailable')
    } finally {
      reads.delete(controller)
      if (!reads.size) this.reading.delete(callKey)
    }
  }
}
