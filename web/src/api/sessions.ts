import { useEffect, useMemo } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { Session, SessionList, UpdateSessionRequest } from '@nerveagents/protocol'
import { useLiveSocket } from '../app/live.js'
import type { LiveEvent } from './ws.js'
import { api, ApiError } from './client.js'

// 保留中心给出的次序。只有新会话和更新时间改变的会话需要重新找位置。
// 和 ListSessionsWithTurn 一样，按更新时间倒序，同一时刻编号大的在前。
function replace(rows: Session[], next: Session) {
  const index = rows.findIndex((row) => row.id === next.id)
  const old = rows[index]
  if (old && old.updatedAt > next.updatedAt) return rows
  const result = rows.slice()
  if (old?.updatedAt === next.updatedAt) {
    result[index] = next
    return result
  }
  if (old) result.splice(index, 1)
  const at = result.findIndex(
    (row) =>
      row.updatedAt < next.updatedAt || (row.updatedAt === next.updatedAt && row.id < next.id),
  )
  result.splice(at < 0 ? result.length : at, 0, next)
  return result
}

function source(client: QueryClient, projectId: string) {
  const queryKey = ['sessions', projectId]
  const removed = new Set<string>()
  let pending: Map<string, Session> | undefined

  function forget(id: string) {
    // 移除消息不带项目编号。只为当前列表或尚在读取的列表保留标记。
    const rows = client.getQueryData<Session[]>(queryKey)
    if (!pending && !rows?.some((row) => row.id === id)) return
    removed.add(id)
    pending?.delete(id)
    if (rows)
      client.setQueryData(
        queryKey,
        rows.filter((item) => item.id !== id),
      )
  }

  function push(event: LiveEvent) {
    if (event.type === 'session_removed') return forget(event.sessionId)
    // 中心在同一会话锁下推送整份会话，包括回合变化。不需要再逐个订阅。
    if (event.type !== 'session' || event.session.projectId !== projectId) return
    const next = event.session
    if (removed.has(next.id)) return
    const queued = pending?.get(next.id)
    if (queued && queued.updatedAt > next.updatedAt) return
    pending?.set(next.id, next)
    client.setQueryData<Session[]>(queryKey, (rows) => rows && replace(rows, next))
  }

  async function read({ signal }: { signal: AbortSignal }) {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new ApiError('project_not_found', 404)
    const changes = new Map<string, Session>()
    pending = changes
    try {
      const { items } = await api.request<SessionList>(
        'GET',
        '/projects/' + projectId + '/sessions',
        undefined,
        { signal },
      )
      // 会话编号不会复用。一次过滤读期间并发删除的所有会话，也防止
      // 刷新得到的旧数据恢复一条已经确认删除的会话。
      let rows = removed.size ? items.filter((row) => !removed.has(row.id)) : items
      for (const next of changes.values()) rows = replace(rows, next)
      return rows
    } finally {
      if (pending === changes) pending = undefined
    }
  }

  async function edit(row: Session, action: 'delete' | UpdateSessionRequest) {
    const url = '/sessions/' + encodeURIComponent(row.id)
    try {
      if (action === 'delete') {
        await api.request<void>('DELETE', url)
        forget(row.id)
      } else {
        const changed = await api.request<Session>('PATCH', url, action)
        // 请求期间另一个页面可能改了标题、开始新回合，甚至删了会话。
        // 只更新仍在列表且未被改名的条目，其他字段保留最新的推送。
        client.setQueryData<Session[]>(queryKey, (rows) =>
          rows?.map((item) =>
            item.id === row.id && item.title === row.title
              ? { ...item, title: changed.title }
              : item,
          ),
        )
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === 'session_not_found') forget(row.id)
      throw error
    } finally {
      // 编辑的答复或推送也会丢。发起过修改后与中心核对当前列表。
      void client.invalidateQueries({ queryKey })
    }
  }
  return { queryKey, read, push, edit }
}

export function useSessions(projectId: string) {
  const live = useLiveSocket()
  const client = useQueryClient()
  const list = useMemo(() => source(client, projectId), [client, projectId])
  useEffect(() => {
    const stopListening = live.listen(list.push)
    let previous = live.getStatus()
    const stopStatus = live.onStatus(() => {
      const next = live.getStatus()
      if (next === 'online') {
        // 首次连接也可能晚于首次请求。不要复用握手前已经发出的请求。
        const filter = { queryKey: list.queryKey }
        const first = client.getQueryData(list.queryKey) === undefined
        if (first) void client.cancelQueries(filter)
        if (first || previous === 'connecting') void client.invalidateQueries(filter)
      }
      previous = next
    })
    return () => {
      stopListening()
      stopStatus()
    }
  }, [live, client, list])
  const query = useQuery({ queryKey: list.queryKey, queryFn: list.read })
  return { query, edit: list.edit }
}
