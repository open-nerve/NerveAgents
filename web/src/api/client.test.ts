import { http, HttpResponse } from 'msw'
import { expect, it, vi } from 'vitest'
import { server } from '../../test/server.js'
import { api, ApiError, onUnauthorized } from './client.js'

const route = '/sessions/s1/prompt'
const once = { idempotent: true }

it('uses the deployed path, sends JSON, and never follows redirects', async () => {
  const base = document.createElement('base')
  base.href = '/lab/'
  document.head.prepend(base)
  const sent = vi.spyOn(globalThis, 'fetch')
  let seen: Request | undefined
  server.use(
    http.post('/lab/api/login', ({ request }) => {
      seen = request
      return HttpResponse.json({ serverVersion: '1' })
    }),
  )
  await expect(api.request('POST', '/login', {})).resolves.toEqual({ serverVersion: '1' })
  expect(seen?.headers.get('Content-Type')).toContain('application/json')
  expect(seen?.headers.has('Idempotency-Key')).toBe(false)
  // msw 的 Request 副本不保留 redirect 选项。
  expect(sent.mock.calls[0]![1]).toMatchObject({
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  })
})

it('accepts a 204 without JSON', async () => {
  server.use(http.post('/api/logout', () => new HttpResponse(null, { status: 204 })))
  await expect(api.request('POST', '/logout')).resolves.toBeUndefined()
})

it.each(['network', 'server'])(
  'retries a numbered write only once after %s failure, with identical bytes',
  async (fault) => {
    const body = { text: 'a' }
    const requests: { key: string | null; same: boolean }[] = []
    server.use(
      http.post('/api' + route, async ({ request }) => {
        requests.push({
          key: request.headers.get('Idempotency-Key'),
          same: (await request.text()) === '{"text":"a"}',
        })
        if (requests.length === 1) {
          body.text = 'b'
          return fault === 'network'
            ? HttpResponse.error()
            : HttpResponse.json({ error: { code: 'internal' } }, { status: 500 })
        }
        return HttpResponse.json({ turnId: 't1' })
      }),
    )
    await expect(api.request('POST', route, body, once)).resolves.toMatchObject({ turnId: 't1' })
    await api.request('POST', route, { text: 'a' }, once)
    expect(requests).toHaveLength(3)
    expect(requests[0]!.key).toMatch(/^[!-~]{1,128}$/)
    expect(requests[1]!.key).toBe(requests[0]!.key)
    expect(requests[2]!.key).not.toBe(requests[0]!.key)
    expect(requests.every(({ same }) => same)).toBe(true)
  },
)

it.each([
  ['GET', '/me', false, 1, 'internal'],
  ['GET', '/projects/p1/options?agent=codex', false, 1, 'internal'],
  ['POST', '/login', false, 1, 'command_result_unknown'],
  ['POST', '/password', true, 1, 'command_result_unknown'],
  ['POST', '/enroll-codes', true, 1, 'command_result_unknown'],
  ['POST', route, true, 2, 'command_result_unknown'],
] as const)(
  'limits retries on network failure of %s %s',
  async (method, path, idempotent, times, code) => {
    const respond = vi.fn(() => HttpResponse.error())
    server.use(http.all('/api' + path, respond))
    await expect(api.request(method, path, undefined, { idempotent })).rejects.toMatchObject({
      status: 0,
      code,
    })
    expect(respond).toHaveBeenCalledTimes(times)
  },
)

it.each([
  [422, 'option_invalid', 'effort', 'effort'],
  [422, 'option_invalid', 'unsupported', undefined],
  [409, 'turn_in_progress', 'mode', undefined],
  [504, 'command_result_unknown', undefined, undefined],
  [504, 'command_undelivered', undefined, undefined],
] as const)(
  'does not retry %d %s or expose the server message',
  async (status, code, option, wanted) => {
    const respond = vi.fn(() =>
      HttpResponse.json({ error: { code, option, message: 'private' } }, { status }),
    )
    server.use(http.post('/api' + route, respond))
    const error = await api.request('POST', route, {}, once).catch((value: unknown) => value)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ code, status })
    expect((error as ApiError).option).toBe(wanted)
    expect(String(error)).not.toContain('private')
    expect(respond).toHaveBeenCalledTimes(1)
  },
)

it('keeps the login retry delay in seconds without retrying', async () => {
  const respond = vi.fn(() =>
    HttpResponse.json(
      { error: { code: 'rate_limited' } },
      {
        status: 429,
        headers: { 'Retry-After': '26' },
      },
    ),
  )
  server.use(http.post('/api/login', respond))
  await expect(api.request('POST', '/login')).rejects.toMatchObject({
    code: 'rate_limited',
    status: 429,
    retryAfter: 26,
  })
  expect(respond).toHaveBeenCalledTimes(1)
})

it.each([
  ['GET', 200, 'internal'],
  ['GET', 503, 'internal'],
  ['POST', 200, 'command_result_unknown'],
  ['POST', 504, 'command_result_unknown'],
] as const)('keeps damaged %s %d responses out of errors', async (method, status, code) => {
  server.use(http.all('/api' + route, () => HttpResponse.text('private', { status })))
  const error = await api.request(method, route).catch((value: unknown) => value)
  expect(error).toMatchObject({ status, code })
  expect(String(error)).not.toContain('private')
})

it('drops unrecognised error codes', async () => {
  server.use(
    http.get('/api/me', () => HttpResponse.json({ error: { code: 'other' } }, { status: 503 })),
  )
  await expect(api.request('GET', '/me')).rejects.toMatchObject({ code: 'internal', status: 503 })
})

it('notifies the shell only about protected routes and supports removal', async () => {
  server.use(http.all('/api/*', () => new HttpResponse(null, { status: 401 })))
  const listener = vi.fn()
  const remove = onUnauthorized(listener)
  try {
    for (const path of ['/login', '/me', '/me?check=1']) {
      await expect(api.request('GET', path)).rejects.toMatchObject({
        status: 401,
        code: 'unauthorized',
      })
    }
    expect(listener).not.toHaveBeenCalled()
    await expect(api.request('GET', '/machines')).rejects.toMatchObject({ status: 401 })
    expect(listener).toHaveBeenCalledTimes(1)
  } finally {
    remove()
  }
  await expect(api.request('GET', '/machines')).rejects.toMatchObject({ status: 401 })
  expect(listener).toHaveBeenCalledTimes(1)
})

it.each([401, 409])(
  'does not retry after receiving %d even if its body is cut off',
  async (status) => {
    const unreadable = new ReadableStream({
      start(controller) {
        controller.error(new Error('private'))
      },
    })
    const sent = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(unreadable, { status }))
    const listener = vi.fn()
    const remove = onUnauthorized(listener)
    try {
      await expect(api.request('POST', route, {}, once)).rejects.toMatchObject({
        status,
        code: status === 401 ? 'unauthorized' : 'internal',
      })
      expect(listener).toHaveBeenCalledTimes(status === 401 ? 1 : 0)
      expect(sent).toHaveBeenCalledTimes(1)
    } finally {
      remove()
    }
  },
)

it('does not notify a new login about a late 401 from the old one', async () => {
  server.use(http.get('/api/machines', () => new HttpResponse(null, { status: 401 })))
  const listener = vi.fn()
  const leave = onUnauthorized(listener)
  const earlier = api.request('GET', '/machines')
  leave()
  const remove = onUnauthorized(listener)
  try {
    await expect(earlier).rejects.toMatchObject({ status: 401 })
    expect(listener).not.toHaveBeenCalled()
  } finally {
    remove()
  }
})

// 只用在时间边界测试。等取消信号，避免模拟服务器的实际调度参与时钟推进。
function neverAnswers() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise<Response>((_, reject) => {
        const signal = init!.signal!
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
  )
}

it('never retries or notifies after a caller aborts', async () => {
  const request = neverAnswers()
  const controller = new AbortController()
  const options = { ...once, signal: controller.signal }
  const pending = api.request('POST', route, undefined, options)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await expect(api.request('POST', route, undefined, options)).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(request).toHaveBeenCalledTimes(1)
})

it.each([
  ['GET', '/machines', 10_000, 'internal'],
  ['GET', '/sessions/s1/records?before=123', 170_000, 'internal'],
  ['GET', '/projects/p1/options?agent=codex', 75_000, 'internal'],
  ['POST', '/sessions/s1/options', 75_000, 'command_result_unknown'],
  ['DELETE', '/projects/p1', 600_000, 'command_result_unknown'],
] as const)(
  'allows the server to finish %s %s but stops waiting after a deadline',
  async (method, path, limit, code) => {
    vi.useFakeTimers()
    const request = neverAnswers()
    const pending = expect(api.request(method, path)).rejects.toMatchObject({ code, status: 0 })
    await vi.advanceTimersByTimeAsync(limit)
    expect(request.mock.calls[0]![1]!.signal!.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(90_000)
    await pending
    expect(vi.getTimerCount()).toBe(0)
  },
)

it('clears the deadline on success and never sends an invalid target', async () => {
  vi.useFakeTimers()
  const sent = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
  await api.request('GET', '/machines')
  expect(vi.getTimerCount()).toBe(0)
  await expect(api.request('POST', '//another.example')).rejects.toMatchObject({
    code: 'invalid_request',
  })
  expect(sent).toHaveBeenCalledTimes(1)
})

it.each(['network', 'server'])(
  'does not replay a numbered write after a login change on %s failure',
  async (fault) => {
    const listener = vi.fn()
    const leave = onUnauthorized(listener)
    let writes = 0
    server.use(
      http.post('/api' + route, () => {
        writes++
        if (writes > 1) return HttpResponse.json({ turnId: 't1' })
        return fault === 'network'
          ? HttpResponse.error()
          : HttpResponse.json({ error: { code: 'internal' } }, { status: 500 })
      }),
    )
    const first = api.request('POST', route, {}, once)
    leave()
    const remove = onUnauthorized(listener)
    try {
      await expect(first).rejects.toMatchObject(
        fault === 'network'
          ? { code: 'command_result_unknown', status: 0 }
          : { code: 'internal', status: 500 },
      )
      expect(writes).toBe(1)
      expect(listener).not.toHaveBeenCalled()
    } finally {
      remove()
    }
  },
)

it.each([
  '/machines',
  '/machines/m1',
  '/projects/p1',
  '/sessions/s1',
  '/sessions/s1/records?before=12',
])('recovers the same read once after a network change on %s', async (path) => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('network'))
    .mockResolvedValueOnce(new Response('{}'))
  await expect(api.request('GET', path)).resolves.toEqual({})
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(String(fetch.mock.calls[1]![0])).toBe(String(fetch.mock.calls[0]![0]))
})

it('leaves a repeated disconnection visible, without retrying a server error', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'))
  await expect(api.request('GET', '/sessions/s1/records')).rejects.toMatchObject({ status: 0 })
  expect(fetch).toHaveBeenCalledTimes(2)
  fetch.mockClear().mockResolvedValue(new Response('{}', { status: 500 }))
  await expect(api.request('GET', '/sessions/s1/records')).rejects.toMatchObject({ status: 500 })
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('does not repeat a session read after cancellation or a change of login', async () => {
  const leave = onUnauthorized(vi.fn())
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'))
  const pending = api.request('GET', '/sessions/s1/records')
  leave()
  await expect(pending).rejects.toMatchObject({ status: 0 })
  expect(fetch).toHaveBeenCalledTimes(1)
  const ctl = new AbortController()
  const other = api.request('GET', '/sessions/s1', undefined, { signal: ctl.signal })
  ctl.abort()
  await expect(other).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('keeps a request identity without repeating an uncertain approval', async () => {
  const seen: (string | null)[] = []
  server.use(
    http.post('/api/sessions/s1/approvals/a/answer', ({ request }) => {
      seen.push(request.headers.get('Idempotency-Key'))
      return HttpResponse.error()
    }),
  )
  await expect(
    api.request(
      'POST',
      '/sessions/s1/approvals/a/answer?view=2',
      { view: 2 },
      { idempotent: true, retry: false },
    ),
  ).rejects.toMatchObject({ code: 'command_result_unknown' })
  expect(seen).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/)])
})

const detailPath = '/sessions/s1/tools/tool/detail'

it('never numbers or retries a detail read, even after a network failure', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network'))
  await expect(
    api.request('POST', detailPath, { view: 2, epoch: 'old' }, { idempotent: true }),
  ).rejects.toMatchObject({ code: 'internal' })
  expect(fetch).toHaveBeenCalledOnce()
  const init = fetch.mock.calls[0]![1]!
  expect(init.cache).toBe('no-store')
  expect(new Headers(init.headers).has('Idempotency-Key')).toBe(false)
})

it('aborts the body of a detail read after twelve seconds and reports a read timeout', async () => {
  vi.useFakeTimers()
  try {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const response = new Response('{}')
      response.text = () =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('stopped'))),
        )
      return response
    })
    const outcome = api
      .request('POST', detailPath, { view: 2, epoch: 'old' })
      .catch((e: unknown) => e)
    await vi.advanceTimersByTimeAsync(11999)
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    expect(await outcome).toMatchObject({ name: 'TimeoutError' })
    expect(fetch).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
