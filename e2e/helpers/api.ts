// 登录好的浏览器：HTTP 接口加一条 WebSocket。每个响应、每条推送都按定义校验
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, vi } from 'vitest'
import { WebSocket } from 'ws'
import type * as P from '@nerveagents/protocol'
// 网页接口的定义不在 `@nerveagents/protocol/validate` 里：产品的 TypeScript 代码都用不着校验它
import { validatorFor } from '../../protocol/ts/test/schemas.js'
import { keepPush, keepRecord, keepText } from './report.js'

/** 等一件事：机器忙的时候也够 */
export const patient = { timeout: 30_000, interval: 50 }

/** 中心没有答应 */
export class Refused extends Error {
  constructor(
    request: string,
    readonly status: number,
    readonly detail: P.ErrorDetail,
  ) {
    super(`${request}: ${status} ${detail.code}`)
  }
}

/** 没有答应的话，为什么；答应了就算没通过 */
export async function refusal(asked: Promise<unknown>): Promise<P.ErrorDetail> {
  const error = await asked.then(
    () => new Error('it was not refused'),
    (error: unknown) => error,
  )
  if (error instanceof Refused) return error.detail
  throw error
}

type Push<T extends P.CenterToWeb['type']> = Extract<P.CenterToWeb, { type: T }>
type Kind = P.TimelineRecord['kind']
type RecordOf<K extends Kind> = Extract<P.TimelineRecord, { kind: K }>
const ended = ({ status }: P.CommandState) => /^(done|failed|undelivered)$/.test(status)

/** JSON.parse 的报错可能带着原文 */
function parse(text: string, from: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${from} is not JSON`)
  }
}

/** 说明里只有位置和规则的名字 */
function check(name: string, value: unknown, from: string): void {
  const valid = validatorFor(name)
  if (valid(value)) return
  const faults = valid.errors!.map(({ instancePath, keyword }) => `${instancePath} ${keyword}`)
  throw new Error(`${from} is not a ${name}: ${faults.join(', ')}`)
}

/** `fault` 在推送的消息不合定义时叫到。凭证一类的都放进 `secrets` */
export function createApi(url: string, fault: (error: Error) => void, secrets: Set<string>) {
  const cookies = new Map<string, string>()
  const pushes: P.CenterToWeb[] = []
  const fetched = new Map<P.CenterToWeb, P.TimelineRecord[]>()
  const connections: { from: number; machines: P.Machine[] }[] = []
  const watched = new Set<string>()
  const missed = new Map<string, { command: P.CommandState; after: number }>()
  let socket: WebSocket | undefined

  const headers = () => ({
    origin: url,
    cookie: [...cookies].map((pair) => pair.join('=')).join('; '),
  })

  /** `answer` 是响应的定义，没有就是不带内容 */
  async function ask<T>(method: string, path: string, answer?: string, body?: object): Promise<T> {
    const request = `${method} ${path}`
    const response = await fetch(`${url}/api${path}`, {
      method,
      headers: {
        ...headers(),
        // 中心重启之后，旧的连接上发不出去
        connection: 'close',
        ...(body && { 'content-type': 'application/json' }),
        ...(method === 'POST' &&
          answer !== 'ToolDetailResponse' && { 'idempotency-key': randomUUID() }),
      },
      ...(body && { body: JSON.stringify(body) }),
      // 中心自己最多等一条指令 30 秒
      signal: AbortSignal.timeout(45_000),
    })
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!
      cookies.set(name!, value!)
      if (value) secrets.add(value)
    }
    const text = await response.text()
    const value = text === '' ? undefined : parse(text, request)
    if (!response.ok) {
      check('ErrorBody', value, request)
      throw new Refused(request, response.status, (value as P.ErrorBody).error)
    }
    if (answer !== undefined) check(answer, value, request)
    else if (value !== undefined) throw new Error(`${request} has an answer`)
    if (answer === 'Session') keepText(secrets, (value as P.Session).title)
    if (answer === 'Project') secrets.add((value as P.Project).path)
    return value as T
  }

  /** 会话的全部记录，一页一页读完 */
  async function records(sessionId: string): Promise<P.TimelineRecord[]> {
    const all: P.TimelineRecord[] = []
    for (let more = true; more;) {
      const query = all.length > 0 ? `?before=${all[0]!.id}` : ''
      const path = `/sessions/${sessionId}/records${query}`
      const page = await ask<P.RecordPage>('GET', path, 'RecordPage')
      for (const record of page.records) keepRecord(secrets, record)
      all.unshift(...page.records)
      more = page.hasMore
    }
    return all
  }

  /** 断线期间删除了会话或机器，重订时中心答的是 session_removed */
  async function subscribe(id: string, again = false): Promise<P.Session | undefined> {
    watched.add(id)
    const before = pushes.length
    socket!.send(JSON.stringify({ type: 'subscribe', sessionId: id }))
    const push = await vi.waitFor(() => {
      if (!watched.has(id)) return undefined
      const found = pushes
        .slice(before)
        .find((p): p is Push<'subscribed'> => p.type === 'subscribed' && p.session.id === id)
      if (!found) throw new Error('no subscribed was pushed')
      return found
    }, patient)
    if (!push) return undefined
    try {
      const page = await api.records(id)
      if (!watched.has(id)) return undefined
      fetched.set(push, page)
    } catch (error) {
      if (!again || !(error instanceof Refused) || error.detail.code !== 'session_not_found') {
        throw error
      }
      // 订阅到取完记录之间才删除。HTTP 和推送哪一个先到都可以。
      await api.pushed('session_removed', (p) => p.sessionId === id, before)
      return undefined
    }
    return push.session
  }

  const api = {
    signIn(password: string) {
      secrets.add(password)
      return ask<P.Me>('POST', '/login', 'Me', { password })
    },
    me: () => ask<P.Me>('GET', '/me', 'Me'),
    changePassword(currentPassword: string, newPassword: string) {
      secrets.add(currentPassword)
      secrets.add(newPassword)
      return ask<void>('POST', '/password', undefined, { currentPassword, newPassword })
    },

    async createCode() {
      const made = await ask<P.CreatedEnrollCode>('POST', '/enroll-codes', 'CreatedEnrollCode')
      secrets.add(made.code)
      return made
    },
    codes: () => ask<P.EnrollCodeList>('GET', '/enroll-codes', 'EnrollCodeList'),
    revokeCode: (id: string) => ask<void>('DELETE', `/enroll-codes/${id}`),
    async enroll(code: string) {
      secrets.add(code)
      const made = await ask<P.EnrollResponse>('POST', '/edge/enroll', 'EnrollResponse', {
        ...{ code, hostname: 'e2e', platform: 'linux', arch: process.arch },
      })
      secrets.add(made.credential)
      return made
    },

    machineView: (id: string) => ask<P.Machine>('GET', `/machines/${id}?view=2`, 'Machine'),
    machine: (id: string) => ask<P.Machine>('GET', `/machines/${id}`, 'Machine'),
    removeMachine: (id: string) => ask<void>('DELETE', `/machines/${id}`),
    createProject(machineId: string, path: string) {
      secrets.add(path)
      return ask<P.Project>('POST', `/machines/${machineId}/projects`, 'Project', { path })
    },
    options: (projectId: string) =>
      ask<P.SessionOptions>('GET', `/projects/${projectId}/options?agent=codex`, 'SessionOptions'),

    createSession: (projectId: string, options: P.ChosenOptions = {}) =>
      ask<P.Session>('POST', `/projects/${projectId}/sessions`, 'Session', {
        ...{ agent: 'codex', options },
      }),
    session: (id: string) => ask<P.Session>('GET', `/sessions/${id}`, 'Session'),
    rename(id: string, title: string) {
      keepText(secrets, title)
      return ask<P.Session>('PATCH', `/sessions/${id}`, 'Session', { title })
    },
    removeSession: (id: string) => ask<void>('DELETE', `/sessions/${id}`),
    history: (id: string) =>
      ask<P.HistoryPage>('GET', `/sessions/${id}/records?view=2`, 'HistoryPage'),
    members: async (id: string, segment: string, epoch: string) => {
      const page = await ask<P.SegmentPage>(
        'GET',
        `/sessions/${id}/segments/${segment}/records?view=2&epoch=${encodeURIComponent(epoch)}`,
        'SegmentPage',
      )
      for (const row of page.records)
        if (row.kind === 'tool_call') keepText(secrets, row.body.summary.preview)
      return page
    },
    detail: (id: string, key: string, epoch: string) =>
      ask<P.ToolDetailResponse>(
        'POST',
        `/sessions/${id}/tools/${key}/detail`,
        'ToolDetailResponse',
        { view: 2, epoch },
      ),
    records,
    prompt(id: string, text: string) {
      keepText(secrets, text)
      return ask<P.PromptResponse>('POST', `/sessions/${id}/prompt`, 'PromptResponse', { text })
    },
    cancel: (id: string, expectedTurnId?: string) =>
      ask<P.CommandAccepted>(
        'POST',
        `/sessions/${id}/cancel`,
        'CommandAccepted',
        expectedTurnId === undefined ? undefined : { expectedTurnId },
      ),
    answer: (id: string, approvalId: string, optionId: string) =>
      ask<P.CommandAccepted>(
        'POST',
        `/sessions/${id}/approvals/${encodeURIComponent(approvalId)}/answer`,
        'CommandAccepted',
        { optionId },
      ),
    setOption: (id: string, option: P.OptionId, value: string) =>
      ask<P.Session>('POST', `/sessions/${id}/options`, 'Session', { option, value }),

    /** 等到会话里有这种记录，`turnId` 不写就不管是哪个回合的。返回最早的一条 */
    recorded: <K extends Kind>(id: string, kind: K, turnId?: string): Promise<RecordOf<K>> =>
      vi.waitFor(async () => {
        const found = (await records(id)).find(
          (record) => record.kind === kind && (turnId ?? record.turnId) === record.turnId,
        )
        if (!found) throw new Error(`there is no ${kind} yet`)
        return found as RecordOf<K>
      }, patient),
    /** 等到回合结束 */
    ended: async (id: string, turnId: string): Promise<P.TurnEndBody> =>
      (await api.recorded(id, 'turn_end', turnId)).body,
    /** 等到消息的指令也有了结局。第一条的结果可能比回合结束来得晚，那之前中心不接下一条 */
    async finished(id: string, prompted: P.PromptResponse): Promise<P.TurnEndBody> {
      await api.settled(prompted.commandId)
      return api.ended(id, prompted.turnId)
    },
    /** agent 说过的话 */
    texts: async (id: string): Promise<string[]> =>
      (await records(id)).flatMap((r) => (r.kind === 'agent_message' ? [r.body.text] : [])),
    /** 等到 agent 说过的话是这些 */
    shows: (id: string, texts: string[]) =>
      vi.waitFor(async () => expect(await api.texts(id)).toEqual(texts), patient),
    /** 等到机器是这个状态 */
    until: (machineId: string, status: P.MachineState): Promise<P.Machine> =>
      vi.waitFor(async () => {
        const machine = await api.machine(machineId)
        expect(machine.status).toBe(status)
        return machine
      }, patient),

    /** 连上 WebSocket。和网页一样，取一遍机器，看着的会话接着看 */
    async connect(recover?: () => Promise<P.CommandState[]>): Promise<void> {
      const from = pushes.length
      const mine = new WebSocket(`${url}/api/ws`, { headers: headers() })
      socket = mine
      mine.on('message', (data) => {
        let push: P.CenterToWeb
        try {
          push = parse((data as Buffer).toString(), 'a pushed message') as P.CenterToWeb
          check('CenterToWeb', push, 'a pushed message')
        } catch (error) {
          return fault(error as Error)
        }
        keepPush(secrets, push)
        if (push.type === 'session_removed') watched.delete(push.sessionId)
        pushes.push(push)
      })
      await once(mine, 'open', { signal: AbortSignal.timeout(patient.timeout) })
      // 中心可能先重连了边缘，再连上网页。只为接通时已经落库却没有收到终态推送的兜底。
      if (recover) {
        for (const command of await recover()) {
          check('CommandState', command, 'a stored command')
          if (!ended(command)) throw new Error('a stored command is not final')
          const received = api.statuses(command.id)
          if (!missed.has(command.id) && !received.some(ended)) {
            missed.set(command.id, { command, after: received.length })
          }
        }
      }
      const { items: machines } = await ask<P.MachineList>('GET', '/machines', 'MachineList')
      connections.push({ from, machines })
      for (const id of watched) await subscribe(id, true)
    },
    /** 推送里看着这个会话。和网页一样，每次订阅之后取一遍记录 */
    async watch(id: string): Promise<P.Session> {
      const session = await subscribe(id)
      if (!session) throw new Error('the session to watch is gone')
      return session
    },
    /** 收到过的推送，按先后 */
    pushes,
    /** 每次订阅之后取到的记录 */
    fetched,
    /** 每次连上之后取到的机器，和它的推送从第几条开始 */
    connections,
    /** 等到有这样一条推送，从第 `after` 条看起 */
    pushed: <T extends P.CenterToWeb['type']>(
      type: T,
      fits: (push: Push<T>) => boolean = () => true,
      after = 0,
    ): Promise<Push<T>> =>
      vi.waitFor(() => {
        const found = pushes.slice(after).find((p) => p.type === type && fits(p as Push<T>))
        if (!found) throw new Error(`no ${type} was pushed`)
        return found as Push<T>
      }, patient),
    /** 推送过的这条指令的状态，按先后 */
    statuses: (commandId: string): P.CommandState[] =>
      pushes.flatMap((p) => (p.type === 'command' && p.command.id === commandId ? p.command : [])),
    /** 等到这条指令有了结局 */
    settled: (commandId: string, limit = patient): Promise<P.CommandState> =>
      vi.waitFor(() => {
        const statuses = api.statuses(commandId)
        const saved = missed.get(commandId)
        // 中心被杀前已落库，可能没来得及推送。不要把查到的混进推送里。
        const final = statuses.find(ended) ?? saved?.command
        if (!final) throw new Error('no final command status was pushed')
        // 终态之后只能再收到相同的结果。快照之前收到的非终态不算。
        const after = saved?.after ?? statuses.indexOf(final) + 1
        for (const status of statuses.slice(after)) {
          expect(status, 'a command changed after its final status').toEqual(
            saved?.command ?? final,
          )
        }
        return final
      }, limit),
    /** WebSocket 关了没有，代号是什么 */
    closed: async () => {
      const signal = AbortSignal.timeout(patient.timeout)
      return (await once(socket!, 'close', { signal }))[0] as number
    },
    close: () => socket?.terminate(),
  }
  return api
}

export type Api = ReturnType<typeof createApi>
