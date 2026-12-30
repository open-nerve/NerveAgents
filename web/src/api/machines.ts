import { useEffect, useState } from 'react'
import {
  useIsFetching,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseQueryResult,
} from '@tanstack/react-query'
import type { AgentStatus, Machine, MachineList } from '@nerveagents/protocol'
import { useConnectionStatus, useLiveSocket } from '../app/live.js'
import { api, ApiError } from './client.js'

const all = ['machines'] as const

function path(id: string) {
  // 地址栏中的 id 未经验证，不能把它解释成路径、查询参数或者 ..。
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ApiError('machine_not_found', 404)
  return '/machines/' + id
}

export async function renameMachine(id: string, name: string): Promise<Machine> {
  return api.request<Machine>('PATCH', path(id), { name })
}

export async function removeMachine(id: string): Promise<void> {
  return api.request<void>('DELETE', path(id))
}

// 同一登录只有一份列表查询。记录请求发出后的变化，晚到的快照不能
// 覆盖这些变化。退出、重新登录和取消请求都不能影响另一份查询。
const pendingLists = new WeakMap<QueryClient, Map<string, Machine | null>>()

// 中心按接入先后排列，推送也按顺序到。更新保留原位，新增的排在最后。
function merge(items: Machine[], changes: Map<string, Machine | null>): Machine[] {
  const machines = new Map(items.map((machine) => [machine.id, machine]))
  for (const [id, machine] of changes) {
    if (machine) machines.set(id, machine)
    else machines.delete(id)
  }
  return [...machines.values()]
}

function updateList(client: QueryClient, id: string, machine: Machine | null) {
  pendingLists.get(client)?.set(id, machine)
  client.setQueryData<Machine[]>(all, (items) => items && merge(items, new Map([[id, machine]])))
}

function updateDetail(client: QueryClient, id: string, machine: Machine | null) {
  const queryKey = [...all, id]
  void client.cancelQueries({ queryKey, exact: true })
  client.setQueryData(queryKey, machine)
}

export function forgetMachine(client: QueryClient, id: string) {
  updateDetail(client, id, null)
  updateList(client, id, null)
}

// 网页握手成功时，机器可能在断线期间离线。等重连触发的刷新完成，
// 或由推送替换快照后再开放操作。普通的聚焦刷新不打断正在填写的表单。
export function useMachineConnection(id?: string) {
  const connection = useConnectionStatus()
  const fetching = useIsFetching({ queryKey: id === undefined ? all : [...all, id], exact: true })
  const [recovering, setRecovering] = useState(false)
  const waiting = connection !== 'online' || (recovering && fetching > 0)
  if (waiting !== recovering) setRecovering(waiting)
  return waiting && connection === 'online' ? 'connecting' : connection
}

function useMachineChanges(id?: string) {
  const live = useLiveSocket()
  const client = useQueryClient()
  useEffect(() => {
    const filter = { queryKey: id === undefined ? all : [...all, id], exact: true }
    let previous = live.getStatus()
    const stop = live.onStatus(() => {
      const status = live.getStatus()
      if (status === 'online') {
        // 重连时 Shell 统一刷新，但 React Query 会复用还没返回过数据的
        // 第一个请求。这个快照可能缺少断开期间的改动，必须重新取。
        const first = client.getQueryData(filter.queryKey) === undefined
        if (first) void client.cancelQueries(filter)
        if (previous === 'connecting' || first) void client.invalidateQueries(filter)
      }
      previous = status
    })
    const forget = live.listen((event) => {
      if (event.type === 'machine_removed') forgetMachine(client, event.machineId)
      if (event.type === 'machine') {
        const machine = event.machine
        updateList(client, machine.id, machine)
        // 有可能正在另一页，已经缓存的详情也要更新。
        if (client.getQueryState([...all, machine.id])) updateDetail(client, machine.id, machine)
      }
    })
    return () => {
      stop()
      forget()
    }
  }, [live, client, id])
}

export function useMachines() {
  useMachineChanges()
  return useQuery({
    queryKey: all,
    queryFn: async ({ signal, client }) => {
      // 首次加载时还没有列表，刷新时又可能少了断线期间的新增。
      // 持续接收推送，在快照上合并请求发出后每台机器的最后一次变动。
      const changes = new Map<string, Machine | null>()
      pendingLists.set(client, changes)
      try {
        const { items } = await api.request<MachineList>('GET', '/machines?view=2', undefined, {
          signal,
        })
        return merge(items, changes)
      } finally {
        if (pendingLists.get(client) === changes) pendingLists.delete(client)
      }
    },
  })
}

function present(machine: Machine | null) {
  if (!machine) throw new ApiError('machine_not_found', 404)
  return machine
}

export function useMachine(id: string): UseQueryResult<Machine> {
  useMachineChanges(id)
  const query = useQuery({
    queryKey: [...all, id],
    queryFn: async ({ signal, client }) => {
      try {
        return await api.request<Machine>('GET', path(id) + '?view=2', undefined, { signal })
      } catch (error) {
        // 错过移除推送时也要清掉缓存，后续刷新失败不能恢复旧数据。
        if (error instanceof ApiError && error.code === 'machine_not_found') {
          if (!signal.aborted) updateList(client, id, null)
          return null
        }
        throw error
      }
    },
    select: present,
  })
  // 普通的刷新失败可以保留上一次的数据，但移除后不能继续操作那台机器。
  if (
    query.isError &&
    query.error instanceof ApiError &&
    query.error.code === 'machine_not_found'
  ) {
    return { ...query, data: undefined, isLoadingError: true, isRefetchError: false }
  }
  return query
}

// 与驱动一样，预发布号按数字、文字逐段比较，忽略构建号。读不出版本时不猜。
function compare(a?: string | null, b?: string | null) {
  const parse = (version?: string | null) => {
    const match =
      /^v?(\d+\.\d+\.\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
        version ?? '',
      )
    return match && { core: match[1]!.split('.'), pre: match[2]?.split('.') }
  }
  const left = parse(a),
    right = parse(b)
  if (!left || !right) return 0
  const order = (x: string, y: string) => {
    const first = /^\d+$/.test(x),
      second = /^\d+$/.test(y)
    if (first !== second) return first ? -1 : 1
    const u = first ? BigInt(x) : x,
      v = second ? BigInt(y) : y
    return u < v ? -1 : u > v ? 1 : 0
  }
  for (const [i, x] of left.core.entries()) {
    const result = order(x, right.core[i]!)
    if (result) return result
  }
  if (!left.pre || !right.pre) return left.pre ? -1 : right.pre ? 1 : 0
  for (const [i, x] of left.pre.entries()) {
    const y = right.pre[i]
    if (y === undefined) return 1
    const result = order(x, y)
    if (result) return result
  }
  return left.pre.length - right.pre.length
}

export function needsEdgeUpgrade(machine: Machine, available: string): boolean {
  return (
    machine.status === 'needs_upgrade' ||
    (machine.status === 'online' && compare(machine.edgeVersion, available) < 0)
  )
}

function unavailable(
  machine: Machine,
  agent?: AgentStatus,
):
  | 'machine_offline'
  | 'agent_not_installed'
  | 'agent_version_too_old'
  | 'agent_not_signed_in'
  | undefined {
  if (machine.status !== 'online') return 'machine_offline'
  if (agent?.installed === false) return 'agent_not_installed'
  if (compare(agent?.version, agent?.minVersion) < 0) return 'agent_version_too_old'
  if (agent?.signedIn === false) return 'agent_not_signed_in'
  // 还没收到检测结果、没问到登录状态，都可以继续尝试读取选项。
  return undefined
}

export function codexStatus(machine: Machine) {
  const agent = machine.agents.find((one) => one.kind === 'codex')
  return {
    agent,
    blocked: unavailable(machine, agent),
    unverified: compare(agent?.version, agent?.verifiedVersion) > 0,
  }
}
