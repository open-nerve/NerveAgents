import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inject } from 'vitest'
import type { CenterToWeb, TimelineRecord } from '@nerveagents/protocol'
import type { Scenario, Step } from '../../edge/test/fake-agent/scenario.js'
import type { Stack } from './stack.js'

/** 整个测试共用。短单词只认带引号的，免得一条 "a" 让所有日志都报错 */
export function keepText(secrets: Set<string>, value?: string | null): void {
  if (!value) return
  if (/^\p{ASCII}{1,8}$/u.test(value)) {
    secrets.add(`"${value}"`)
    secrets.add(`'${value}'`)
  } else secrets.add(value)
}

/** 断线期间程序可能已经写了日志，网页却还没收到任何推送。 */
export function keepScenario(secrets: Set<string>, scenario: Scenario): void {
  const hide = (value?: string) => {
    keepText(secrets, value)
    // 断言可能只打印某一行，尤其是拆开核对首行和原生历史时。
    if (value && /[\r\n]/.test(value))
      for (const line of value.split(/[\r\n]/)) keepText(secrets, line)
  }
  // 原始事件中的输入、输出和错误也可能出现在测试断言里，不只保护工具标题。
  const privateFields = new Set([
    'rawInput',
    'rawOutput',
    'content',
    'text',
    'command',
    'cwd',
    'title',
    'oldText',
    'newText',
    'path',
  ])
  function wire(value: unknown, privateValue = false): void {
    if (typeof value === 'string' && privateValue) hide(value)
    else if (value && typeof value === 'object') {
      for (const [key, part] of Object.entries(value))
        wire(part, privateValue || privateFields.has(key))
    }
  }
  function remember(steps: Step[]) {
    for (const step of steps) {
      if ('wire' in step) wire(step.wire)
      if ('wireAround' in step) wire(step.wireAround)
      if (step.do === 'message') {
        step.parts.forEach(hide)
        hide(step.parts.join(''))
      } else if (step.do === 'tool') {
        step.titles.forEach(hide)
        hide(step.command?.command)
        hide(step.command?.cwd)
        wire(step.diffs)
      } else if (step.do === 'fail') {
        hide(step.message)
        hide(step.details)
        hide(step.dataMessage)
      } else if (step.do === 'title' || step.do === 'permission') hide(step.title)
      else if (step.do === 'after_turn') remember(step.steps)
    }
  }
  scenario.turns?.forEach(remember)
  for (const [question, steps] of Object.entries(scenario.byPrompt ?? {})) {
    hide(question)
    remember(steps)
  }
}

export function keepRecord(secrets: Set<string>, record: TimelineRecord): void {
  const { body } = record
  if ('text' in body) keepText(secrets, body.text)
  if (record.kind === 'turn_end') keepText(secrets, record.body.message)
  if (record.kind !== 'approval') return
  const { title, detail } = record.body
  keepText(secrets, title)
  keepText(secrets, detail.command)
  if (detail.cwd) secrets.add(detail.cwd)
  for (const path of detail.paths ?? []) secrets.add(path)
  for (const diff of detail.diffs ?? []) secrets.add(diff.path)
}

/** 收到且校验通过时登记，出错后不再解析可能损坏的推送 */
export function keepPush(secrets: Set<string>, push: CenterToWeb): void {
  if ('session' in push) keepText(secrets, push.session.title)
  if (push.type === 'record') keepRecord(secrets, push.record)
  if (push.type === 'live') {
    if ('text' in push.event) keepText(secrets, push.event.text)
  }
}

/** 也要认出 JSON 日志里带转义的写法。比整份日志还长的消息就不用再编码了 */
export function* hiddenValues(secrets: ReadonlySet<string>, max: number): Iterable<string> {
  for (const value of secrets) {
    if (!value || value.length > max) continue
    yield value
    if (/["\\\p{Cc}]/u.test(value)) yield JSON.stringify(value).slice(1, -1)
  }
}

export function redact(text: string, secrets: ReadonlySet<string>): string {
  // 新密码可能以旧密码开头，要先换掉长的
  const hidden = [...hiddenValues(secrets, text.length)].sort((a, b) => b.length - a.length)
  for (const value of hidden) text = text.replaceAll(value, '…')
  return text
}

/** 只取原因，不把附带原始值的断言交给 Vitest 打印 */
function reasons(error: unknown): string {
  const seen = new Set<unknown>()
  const messages: string[] = []
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error)
    messages.push(error.message)
    error = error.cause
  }
  if (!seen.has(error) && error !== undefined) messages.push(String(error))
  return messages.join('\nCaused by: ')
}

/** 失败时把经过写进文件。写不成时也能看到种子、步骤和原来的报错位置 */
export async function explain(
  error: unknown,
  name: string,
  stack: Pick<Stack, 'secrets' | 'report'>,
  steps: readonly string[] = [],
  reports = inject('run').reports,
): Promise<Error> {
  const clean = (text: string) => redact(text, stack.secrets)
  const what = clean([name, ...steps, reasons(error)].join('\n'))
  let where: string
  try {
    const base = clean(name)
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .slice(0, 80)
    const file = join(reports, `${base}.log`)
    await mkdir(reports, { recursive: true })
    await writeFile(file, `${what}\n${clean(stack.report())}\n`)
    where = `经过见 ${file}`
  } catch (failure) {
    where = `经过没有写成：${reasons(failure)}`
  }
  const result = new Error(`${what}\n${clean(where)}`)
  const frames = error instanceof Error && error.stack?.match(/^ +at .+$/gm)
  if (frames) result.stack = `Error: ${result.message}\n${clean(frames.join('\n'))}`
  return result
}
