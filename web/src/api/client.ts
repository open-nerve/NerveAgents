import { ERROR_CODES, type ErrorCode, type OptionId } from '@nerveagents/protocol'
import { apiUrl } from './base.js'

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status = 0,
    readonly option?: OptionId,
    readonly retryAfter?: number,
  ) {
    // 服务端说明、解析失败的原文和网络异常都可能带用户内容。
    super(code)
    this.name = 'ApiError'
  }
}

const unauthorized = new Set<() => void>()

/** 每次注册的身份不同。前一个登录迟到的 401 不该影响下一个登录。 */
export function onUnauthorized(fn: () => void): () => void {
  const listener = () => fn()
  unauthorized.add(listener)
  return () => unauthorized.delete(listener)
}

interface Options {
  idempotent?: boolean
  retry?: boolean
  signal?: AbortSignal
}

function key(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
}

// 删除最久 10 分钟。取项目选项和修改操作可能等机器 75 秒，其余读取中心限制 10 秒。
function timeoutMs(method: string, url: URL): number {
  if (method === 'DELETE') return 660_000
  // 一页记录可能有 8 MiB，网速 50 KiB/s 时要传近 3 分钟。
  if (method === 'GET' && /\/(records|approvals\/pending|timeline\/changes)$/.test(url.pathname))
    return 200_000
  if (method === 'GET' && !url.pathname.endsWith('/options')) return 30_000
  return 100_000
}

async function send(url: URL, init: RequestInit, signal: AbortSignal | undefined, detail: boolean) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = detail
    ? setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), 12_000)
    : setTimeout(abort, timeoutMs(init.method!, url))
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    // 正文也算在时限里。失败的状态码已经收到，读不到说明也不能当成未收到应答。
    const text = response.ok ? await response.text() : await response.text().catch(() => '')
    if (detail) controller.signal.throwIfAborted()
    return { response, text }
  } catch (error) {
    // 浏览器读取正文时可能只抛 AbortError，仍要保留详情超时这一原因。
    if (detail) controller.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function failure(response: Response, body: unknown, fallback: ErrorCode): ApiError {
  const { status } = response
  if (status === 401) return new ApiError('unauthorized', status)
  const error = (body as { error?: { code?: unknown; option?: unknown } } | null)?.error
  const unknown = status <= 500 ? 'internal' : fallback
  const code = ERROR_CODES.find((c) => c === error?.code) ?? unknown
  const id = error?.option
  const option =
    code === 'option_invalid' && (id === 'effort' || id === 'model' || id === 'mode')
      ? id
      : undefined
  const seconds = response.headers.get('Retry-After')
  const retryAfter =
    seconds && /^\d+$/.test(seconds) && Number.isSafeInteger(Number(seconds))
      ? Number(seconds)
      : undefined
  return new ApiError(code, status, option, retryAfter)
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  { idempotent = false, retry: allowRetry = true, signal }: Options = {},
): Promise<T> {
  signal?.throwIfAborted()
  method = method.toUpperCase()
  let url: URL
  let bytes: string | undefined
  try {
    url = apiUrl(path)
    bytes = JSON.stringify(body)
  } catch {
    throw new ApiError('invalid_request')
  }

  const endpoint = path.split('?', 1)[0]!
  // 工具详情使用 POST 防止预取。只读且低频，不进入指令重试、编号或结果提示。
  const detail = method === 'POST' && /^\/sessions\/[^/]+\/tools\/[^/]+\/detail$/.test(endpoint)
  if (detail) idempotent = false
  const listeners = endpoint === '/login' || endpoint === '/me' ? [] : [...unauthorized]
  // 这些接口不支持按编号去重，误传 idempotent 也不能重做。
  const retryable =
    idempotent && !['/login', '/password', '/logout', '/enroll-codes'].includes(endpoint)
  // 第一次请求可能根本没送到。发起操作的登录已经结束时，不能带着
  // 新登录的 Cookie 重发旧操作。没有注册登录监听的独立客户端照常工作。
  const sameLogin = () => listeners.every((listener) => unauthorized.has(listener))
  const fallback = method === 'GET' || detail ? 'internal' : 'command_result_unknown'
  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers: {
      ...(bytes !== undefined && { 'Content-Type': 'application/json' }),
      ...(idempotent && { 'Idempotency-Key': key() }),
    },
    ...(bytes !== undefined && { body: bytes }),
  }

  // 切换网络时，浏览器可能同时中断会话、机器和历史的读取。只补读中心的
  // 数据，不重复询问登录状态或让机器重新读取选项。超时、取消和 HTTP 错误直接报告。
  const read =
    method === 'GET' &&
    /^\/(machines|projects|sessions)(\/|$)/.test(endpoint) &&
    !endpoint.endsWith('/options')
  // 有编号的操作，只有网络没有应答、中心答复 500 时才重试一次。
  // 编号、路径和正文在循环外定格，避免期间的编辑改变请求。
  for (let retry = allowRetry && (retryable || read); ; retry = false) {
    let answer
    try {
      answer = await send(url, init, signal, detail)
    } catch (error) {
      signal?.throwIfAborted()
      if (detail && error instanceof DOMException && error.name === 'TimeoutError')
        throw new DOMException('timeout', 'TimeoutError')
      if (retry && (retryable || error instanceof TypeError) && sameLogin()) continue
      throw new ApiError(fallback)
    }
    signal?.throwIfAborted()
    const { response, text } = answer
    if (retry && retryable && response.status === 500 && sameLogin()) continue
    if (response.status === 401) {
      for (const listener of listeners) if (unauthorized.has(listener)) listener()
    }
    if (response.status === 204) return undefined as T
    const data = parse(text)
    if (!response.ok) throw failure(response, data, fallback)
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new ApiError(fallback, response.status)
    return data as T
  }
}

export const api = { request }
