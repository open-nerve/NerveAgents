import { screen, fireEvent, act, waitFor } from '@testing-library/react'
import { it, expect } from 'vitest'
import { http, HttpResponse } from 'msw'
import type { Session, Machine, Turn, TimelineRecord } from '@nerveagents/protocol'
import { signedIn, openPage } from '../../test/browser.js'
import { server } from '../../test/server.js'
import { remember } from '../app/preferences.js'

const at = new Date().toISOString()
const turn: Turn = { id: 't', index: 1, status: 'running', startedAt: at, endedAt: null }
const session: Session = {
  id: 's',
  agent: 'codex',
  projectId: 'p',
  title: 'Shop',
  currentTurn: null,
  createdAt: at,
  updatedAt: at,
  options: null,
  chosenOptions: { model: 'big' },
}
const machine: Machine = {
  id: 'm',
  name: 'Studio',
  status: 'online',
  os: null,
  edgeVersion: null,
  agents: [],
  lastSeenAt: null,
}
const options = {
  model: {
    current: 'small',
    choices: [
      { value: 'big', label: 'Large' },
      { value: 'small', label: 'Small' },
    ],
  },
  effort: { current: 'high', choices: [{ value: 'high', label: 'High' }] },
  mode: null,
}
const first: Extract<TimelineRecord, { kind: 'user_message' }> = {
  id: 10,
  at,
  turnId: 't',
  kind: 'user_message',
  body: { text: 'Message' },
}
const version = { view: 2, epoch: 'e', revision: '1' } as const
function page(records: TimelineRecord[], more = false, revision = '1') {
  const rows = records.map(({ id, ...row }) => ({ ...row, recordId: String(id), revision }))
  return {
    ...version,
    revision,
    records: rows,
    turns: [],
    segments: [],
    page: {
      hasBefore: more,
      hasAfter: false,
      first: rows[0]?.recordId,
      last: rows.at(-1)?.recordId,
    },
  }
}
async function mount(
  current = session,
  records: TimelineRecord[] = [],
  more = false,
  loadOptions: () => Response | Promise<Response> = () => HttpResponse.json(options),
) {
  const sockets = signedIn()
  remember('scope', '1')
  server.use(
    http.get('*/api/projects/p', () =>
      HttpResponse.json({ id: 'p', machineId: 'm', path: '/shop', name: 'Web' }),
    ),
    http.get('*/api/machines/m', () => HttpResponse.json(machine)),
    http.get('*/api/projects/p/options', loadOptions),
    http.get('*/api/sessions/s', () => HttpResponse.json(current)),
    http.get('*/api/sessions/:id/approvals/pending', () =>
      HttpResponse.json(
        page(records.filter((r) => r.kind === 'approval' && r.body.state.status === 'pending')),
      ),
    ),
    http.get('*/api/sessions/:id/timeline/changes', () =>
      HttpResponse.json({ ...version, upper: '1', changes: [] }),
    ),
    http.get('*/api/sessions/s/records', ({ request }) => {
      const url = new URL(request.url)
      if (url.searchParams.get('before') === '10')
        return HttpResponse.json(page([{ ...first, id: 3, body: { text: 'Previous' } }]))
      return HttpResponse.json(page(records, more))
    }),
  )
  await openPage('/sessions/s')
  await waitFor(
    () =>
      expect(sockets.at(-1)?.sent.some((row) => JSON.parse(row).type === 'subscribe')).toBe(true),
    { timeout: 4000 },
  )
  const socket = sockets.at(-1)!
  expect(new URL(socket.url).searchParams.get('view')).toBe('2')
  act(() => socket.push({ type: 'subscribed', ...version, session: current }))
  await screen.findByRole('heading', { name: 'Shop' })
  return socket
}
const input = () => screen.getByRole('textbox', { name: '消息' })
const btn = (name: string) => screen.getByRole('button', { name })
it('loads the project options for a blank session, applies chosen values, posts on Enter and respects composition', async () => {
  let count = 0
  server.use(
    http.post('*/api/sessions/s/prompt', () => {
      count++
      return HttpResponse.json({ turnId: 't', commandId: 'c' })
    }),
  )
  const socket = await mount()
  await screen.findByText('还没有消息')
  expect(await screen.findByRole('combobox', { name: '模型' })).toHaveValue('big')
  fireEvent.change(input(), { target: { value: 'Hello' } })
  expect(fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })).toBe(true)
  expect(fireEvent.keyDown(input(), { key: 'Enter', shiftKey: true })).toBe(true)
  expect(count).toBe(0)
  fireEvent.keyDown(input(), { key: 'Enter' })
  await waitFor(() => expect(count).toBe(1))
  act(() => socket.push({ type: 'turn', turn, sessionId: 's' }))
  expect(await screen.findByRole('button', { name: '取消回合' })).toBeEnabled()
  act(() =>
    socket.push({
      type: 'live',
      sessionId: 's',
      turnId: 't',
      event: {
        kind: 'activity',
        toolCallId: 'call',
        toolKind: 'read',
        status: 'in_progress',
        title: 'Inspect',
      },
    }),
  )
  expect(screen.queryByText('Inspect')).toBeNull()
  expect(await screen.findByText('Codex 正在处理')).toBeVisible()
})
it('keeps history readable offline and loads earlier messages in order', async () => {
  const socket = await mount({ ...session, currentTurn: turn, options }, [first], true)
  await screen.findByText('Message')
  act(() => socket.push({ type: 'machine', machine: { ...machine, status: 'offline' } }))
  await screen.findByText('机器离线，状态未知')
  expect(input()).toBeDisabled()
  expect(btn('取消回合')).toBeDisabled()
  fireEvent.click(btn('加载更早的记录'))
  await screen.findByText('Previous')
  expect(
    [...document.querySelectorAll('[data-record-id]')].map((e) => e.getAttribute('data-record-id')),
  ).toEqual(['3', '10'])
  act(() => socket.push({ type: 'machine', machine }))
  await waitFor(() => expect(btn('取消回合')).toBeEnabled())
})
it('replaces all option groups on success and explains blocked commands', async () => {
  server.use(
    http.post('*/api/sessions/s/options', () =>
      HttpResponse.json({
        ...session,
        options: { model: null, mode: options.effort, effort: null },
        chosenOptions: { mode: 'high' },
      }),
    ),
    http.post('*/api/sessions/s/prompt', () =>
      HttpResponse.json({ error: { code: 'agent_command_not_allowed' } }, { status: 409 }),
    ),
  )
  await mount({ ...session, options })
  fireEvent.change(await screen.findByRole('combobox', { name: '模型' }), {
    target: { value: 'small' },
  })
  await screen.findByRole('combobox', { name: '档位' })
  expect(screen.queryByRole('combobox', { name: '强度' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: '模型' })).toBeNull()
  fireEvent.change(input(), { target: { value: '/sample' } })
  fireEvent.click(btn('发送'))
  await screen.findByRole('alert')
  expect(input()).toHaveValue('/sample')
})
it('blocks oversize messages by encoded body length and shows a removed session', async () => {
  const socket = await mount({ ...session, options })
  await screen.findByText('还没有消息')
  fireEvent.change(input(), { target: { value: '界'.repeat(350000) } })
  expect(btn('发送')).toBeDisabled()
  expect(screen.getByText(/1 MiB/)).toBeVisible()
  act(() => socket.push({ type: 'session_removed', sessionId: 's' }))
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  expect(screen.getByRole('link', { name: '全部机器' })).toBeVisible()
})
it('keeps an approval visible and disables its choices offline, then permits one answer', async () => {
  let answers = 0
  const pending: TimelineRecord = {
    id: 11,
    turnId: 't',
    at,
    kind: 'approval',
    body: {
      approvalId: 'a',
      title: 'Inspect',
      toolKind: 'read',
      detail: { command: 'read' },
      state: { status: 'pending' },
      options: [{ kind: 'allow_once', optionId: 'once', label: 'Allow once' }],
    },
  }
  server.use(
    http.post('*/api/sessions/s/approvals/a/answer', () => {
      answers++
      return HttpResponse.json({ view: 2, epoch: 'e', commandId: 'accepted', claimedRevision: '2' })
    }),
  )
  const socket = await mount(
    { ...session, currentTurn: { ...turn, status: 'awaiting_approval' }, options },
    [first, pending],
  )
  const allow = await screen.findByRole('button', { name: /允许一次/ })
  act(() => socket.push({ type: 'machine', machine: { ...machine, status: 'offline' } }))
  await waitFor(() => expect(allow).toBeDisabled())
  act(() => socket.push({ type: 'machine', machine }))
  await waitFor(() => expect(allow).toBeEnabled())
  fireEvent.click(allow)
  fireEvent.click(allow)
  await waitFor(() => expect(answers).toBe(1))
  act(() =>
    socket.push({
      type: 'command',
      command: { id: 'accepted', sessionId: 's', kind: 'answer_approval', status: 'done' },
    }),
  )
  // 指令已完成，但审批记录还没送到。中心仍然占用这条审批。
  expect(allow).toBeDisabled()
  fireEvent.click(allow)
  const completed = page(
    [{ ...pending, body: { ...pending.body, state: { status: 'answered', optionId: 'once' } } }],
    false,
    '3',
  )
  server.use(
    http.get('*/api/sessions/s/approvals/pending', () => HttpResponse.json(page([], false, '3'))),
    http.get('*/api/sessions/s/timeline/changes', () =>
      HttpResponse.json({ ...version, revision: '3', upper: '3', changes: completed.records }),
    ),
  )
  act(() => socket.push({ type: 'timeline_changed', ...version, sessionId: 's', revision: '3' }))
  await screen.findByText(/已回答/)
  expect(answers).toBe(1)
  expect(screen.queryByRole('button', { name: /允许一次/ })).toBeNull()
})
it('exposes retry only after a locally submitted prompt is known undelivered', async () => {
  let prompts = 0
  server.use(
    http.post('*/api/sessions/s/prompt', () =>
      HttpResponse.json({ turnId: 't', commandId: 'c' + ++prompts }),
    ),
  )
  const socket = await mount({ ...session, options })
  await screen.findByText('还没有消息')
  const update = (id: string, status: 'undelivered' | 'unknown') =>
    act(() =>
      socket.push({ type: 'command', command: { id, sessionId: 's', kind: 'prompt', status } }),
    )
  update('other', 'undelivered')
  expect(screen.queryByRole('button', { name: '重新发送' })).toBeNull()
  fireEvent.change(input(), { target: { value: 'Hello' } })
  fireEvent.click(btn('发送'))
  await waitFor(() => expect(input()).toHaveValue(''))
  update('c1', 'unknown')
  await screen.findByText('操作结果未知。')
  expect(screen.queryByRole('button', { name: '重新发送' })).toBeNull()
  update('c1', 'undelivered')
  await screen.findByText('指令未送达机器。')
  await waitFor(() => expect(btn('重新发送')).toBeEnabled())
  fireEvent.click(btn('重新发送'))
  await waitFor(() => expect(prompts).toBe(2))
})
it('keeps a queued message unsent if a change fails and shows the rejected option', async () => {
  let sent = 0
  server.use(
    http.post('*/api/sessions/s/options', () =>
      HttpResponse.json({ error: { code: 'option_invalid', option: 'model' } }, { status: 409 }),
    ),
    http.post('*/api/sessions/s/prompt', () => {
      sent++
      return HttpResponse.error()
    }),
  )
  await mount({ ...session, options })
  await screen.findByText('还没有消息')
  fireEvent.change(input(), { target: { value: 'keep' } })
  fireEvent.change(screen.getByRole('combobox', { name: '模型' }), { target: { value: 'small' } })
  fireEvent.click(btn('发送'))
  await screen.findByText(/请核对模型/)
  expect(input()).toHaveValue('keep')
  expect(sent).toBe(0)
})
it('cannot answer a stale approval or send while a resubscription is catching up', async () => {
  const pending: TimelineRecord = {
    id: 11,
    turnId: 't',
    at,
    kind: 'approval',
    body: {
      approvalId: 'a',
      title: 'Inspect',
      toolKind: 'read',
      detail: { command: 'read' },
      state: { status: 'pending' },
      options: [{ kind: 'allow_once', optionId: 'once', label: 'Allow once' }],
    },
  }
  const socket = await mount({ ...session, currentTurn: turn, options }, [first, pending], true)
  const allow = await screen.findByRole('button', { name: /允许一次/ })
  await waitFor(() => expect(allow).toBeEnabled())
  let release!: () => void
  const slow = new Promise<void>((r) => {
    release = r
  })
  server.use(
    http.get('*/api/sessions/s/records', async () => {
      await slow
      return HttpResponse.json(page([pending]))
    }),
  )
  act(() => socket.push({ type: 'subscribed', ...version, session: { ...session, options } }))
  try {
    expect(allow).toBeDisabled()
    expect(input()).toBeDisabled()
    expect(btn('加载更早的记录')).toBeDisabled()
  } finally {
    release()
  }
  await waitFor(() => expect(input()).toBeEnabled())
  expect(allow).toBeDisabled()
})
it('does not claim an old online status after machine refresh fails and offers retry', async () => {
  await mount({ ...session, options }, [first])
  await screen.findByText('Message')
  let failed = true
  server.use(
    http.get('*/api/machines/m', () =>
      failed ? HttpResponse.error() : HttpResponse.json(machine),
    ),
  )
  fireEvent(window, new Event('visibilitychange'))
  const retry = await screen.findByRole('button', { name: '重试' })
  expect(screen.queryByText('在线')).toBeNull()
  expect(input()).toBeDisabled()
  failed = false
  fireEvent.click(retry)
  await waitFor(() => expect(input()).toBeEnabled())
  expect(screen.getByText('在线')).toBeVisible()
})

it('returns to the right approval for review without repeating the last choice', async () => {
  let calls = 0
  const approvals: TimelineRecord[] = ['Read files', 'Change config'].map((title, i) => ({
    kind: 'approval',
    id: 11 + i,
    turnId: 't',
    at,
    body: {
      approvalId: 'a' + i,
      title,
      toolKind: 'edit',
      detail: { command: 'check ' + i, truncated: true },
      options: [
        { kind: 'allow_once', optionId: 'yes', label: 'Yes' },
        { kind: 'reject_once', optionId: 'no', label: 'No' },
      ],
      state: { status: 'pending' },
    },
  }))
  const socket = await mount({ ...session, currentTurn: turn, options }, [first, ...approvals])
  server.use(
    http.post('*/api/sessions/s/approvals/:id/answer', () =>
      HttpResponse.json({ view: 2, epoch: 'e', commandId: 'a' + calls++, claimedRevision: '2' }),
    ),
  )
  await screen.findByText('Change config')
  for (const [i, label] of ['允许一次', '拒绝'].entries()) {
    const button = screen.getAllByRole('button', { name: label })[i]!
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    await waitFor(() => expect(calls).toBe(i + 1))
    act(() =>
      socket.push({
        type: 'command',
        command: { id: 'a' + i, sessionId: 's', kind: 'answer_approval', status: 'undelivered' },
      }),
    )
    await screen.findByRole('button', {
      name: i === 0 ? /重新核对.*Read files/ : /重新核对.*Change config/,
    })
  }
  expect(screen.queryByRole('button', { name: '重新发送' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /重新核对.*Change config/ }))
  expect(document.activeElement?.getAttribute('data-record-id')).toBe('12')
  expect(calls).toBe(2)
})

it('does not bring a removed project back when a later refresh fails', async () => {
  await mount({ ...session, options }, [first])
  await screen.findByText('Message')
  let missing = true
  server.use(
    http.get('*/api/projects/p', () =>
      missing
        ? HttpResponse.json({ error: { code: 'project_not_found' } }, { status: 404 })
        : HttpResponse.error(),
    ),
  )
  fireEvent(window, new Event('focus'))
  await screen.findByText('中心找不到这个项目。')
  expect(screen.queryByRole('textbox')).toBeNull()
  missing = false
  fireEvent.click(btn('重试'))
  await screen.findByText('暂时连不上中心')
  expect(screen.queryByText('Message')).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('blocks an undelivered prompt retry while choices are unavailable', async () => {
  server.use(
    http.post('*/api/sessions/s/prompt', () => HttpResponse.json({ turnId: 't', commandId: 'c' })),
  )
  const socket = await mount({ ...session, options })
  await screen.findByText('还没有消息')
  fireEvent.change(input(), { target: { value: 'Hello' } })
  fireEvent.click(btn('发送'))
  await waitFor(() => expect(input()).toHaveValue(''))
  act(() =>
    socket.push({
      type: 'command',
      command: { id: 'c', sessionId: 's', kind: 'prompt', status: 'undelivered' },
    }),
  )
  await screen.findByText('指令未送达机器。')
  await waitFor(() => expect(btn('重新发送')).toBeEnabled())
  act(() =>
    socket.push({
      type: 'session',
      session: { ...session, options, chosenOptions: { model: 'unavailable' } },
    }),
  )
  await screen.findByText('部分选择已不可用，请核对并重新选择。')
  expect(screen.queryByText('可以发送消息')).toBeNull()
  expect(btn('重新发送')).toBeDisabled()
  act(() => socket.push({ type: 'session', session: { ...session, options } }))
  expect(btn('重新发送')).toBeEnabled()
})

it('requests fresh choices when a first-turn read spans a machine reconnect', async () => {
  let release!: () => void
  const slow = new Promise<void>((r) => {
    release = r
  })
  let requests = 0
  const socket = await mount(session, [], false, async () => {
    const value = ++requests === 1 ? 'old' : 'new'
    if (value === 'old') await slow
    return HttpResponse.json({
      ...options,
      mode: { current: value, choices: [{ value, label: value }] },
    })
  })
  await waitFor(() => expect(requests).toBe(1))
  act(() => socket.push({ type: 'machine', machine: { ...machine, status: 'offline' } }))
  await screen.findByText('机器离线，状态未知')
  act(() => socket.push({ type: 'machine', machine }))
  try {
    await waitFor(() => expect(requests).toBe(2))
  } finally {
    release()
  }
  expect(await screen.findByRole('combobox', { name: '档位' })).toHaveValue('new')
  await waitFor(() => expect(input()).toBeEnabled())
})

it('keeps the draft but pauses sending until a failed project refresh recovers', async () => {
  await mount({ ...session, options }, [first])
  await screen.findByText('Message')
  fireEvent.change(input(), { target: { value: 'Draft' } })
  server.use(http.get('*/api/projects/p', () => HttpResponse.error()))
  fireEvent(window, new Event('focus'))
  await screen.findByText('暂时连不上中心')
  expect(screen.getByText('Message')).toBeVisible()
  expect(input()).toHaveValue('Draft')
  expect(btn('发送')).toBeDisabled()
  server.use(
    http.get('*/api/projects/p', () =>
      HttpResponse.json({ id: 'p', machineId: 'm', path: '/shop', name: 'Web' }),
    ),
  )
  fireEvent.click(btn('重试'))
  await waitFor(() => expect(btn('发送')).toBeEnabled())
  expect(input()).toHaveValue('Draft')
})

it('does not trust an old machine snapshot when moving to another session', async () => {
  const socket = await mount({ ...session, options }, [first])
  await waitFor(() => expect(input()).toBeEnabled())
  fireEvent.change(input(), { target: { value: 'First draft' } })
  let release!: () => void
  const slow = new Promise<void>((r) => {
    release = r
  })
  let reading = false
  const next = { ...session, id: 's2', title: 'Other', options }
  const offline = { ...machine, status: 'offline' as const }
  server.use(
    http.get('*/api/machines/m', async () => {
      reading = true
      await slow
      return HttpResponse.json(offline)
    }),
    http.get('*/api/sessions/s2', () => HttpResponse.json(next)),
    http.get('*/api/sessions/s2/records', () => HttpResponse.json(page([]))),
  )
  try {
    history.pushState(null, '', '/sessions/s2')
    fireEvent(window, new PopStateEvent('popstate'))
    await waitFor(() =>
      expect(socket.sent.some((row) => JSON.parse(row).sessionId === 's2')).toBe(true),
    )
    act(() => socket.push({ type: 'machine', machine: offline }))
    act(() => socket.push({ type: 'subscribed', ...version, session: next }))
    await waitFor(() => expect(reading).toBe(true))
    expect(screen.queryByText('在线')).toBeNull()
    const draft = screen.queryByRole('textbox', { name: '消息' })
    if (draft) expect(draft).toBeDisabled()
  } finally {
    release()
  }
  await screen.findByText('机器离线，状态未知')
  expect(input()).toHaveValue('')
  expect(input()).toBeDisabled()
})

it('keeps the follow-up draft when its model disappears while awaiting the first command', async () => {
  let posts = 0
  server.use(
    http.post('*/api/sessions/s/prompt', () =>
      HttpResponse.json({ turnId: 't', commandId: 'c' + ++posts }),
    ),
  )
  const socket = await mount({ ...session, options })
  await waitFor(() => expect(input()).toBeEnabled())
  fireEvent.change(input(), { target: { value: 'first' } })
  fireEvent.click(btn('发送'))
  await waitFor(() => expect(input()).toHaveValue(''))
  act(() => socket.push({ type: 'turn', sessionId: 's', turn }))
  act(() =>
    socket.push({
      type: 'turn',
      sessionId: 's',
      turn: { ...turn, status: 'completed', endedAt: at },
    }),
  )
  fireEvent.change(input(), { target: { value: 'next' } })
  fireEvent.click(btn('发送'))
  expect(input()).toBeDisabled()
  expect(posts).toBe(1)
  const model = { current: 'small', choices: [{ value: 'small', label: 'Small' }] }
  act(() =>
    socket.push({ type: 'session', session: { ...session, options: { ...options, model } } }),
  )
  await screen.findByText('部分选择已不可用，请核对并重新选择。')
  act(() =>
    socket.push({
      type: 'command',
      command: { id: 'c1', sessionId: 's', kind: 'prompt', status: 'done' },
    }),
  )
  await waitFor(() => expect(input()).toBeEnabled())
  expect(posts).toBe(1)
  expect(input()).toHaveValue('next')
  expect(screen.getByText(/请核对模型/)).toBeVisible()
})
