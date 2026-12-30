import { useQuery, type QueryClient } from '@tanstack/react-query'
import type { Project, ProjectList } from '@nerveagents/protocol'
import { api, ApiError } from './client.js'

function path(id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ApiError('project_not_found', 404)
  return '/projects/' + id
}

function listPath(machineId: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(machineId)) throw new ApiError('machine_not_found', 404)
  return '/machines/' + machineId + '/projects'
}

// 项目没有推送。离开页面不保留旧项目，避免重新进入时操作已移除的目录。
export function useProjects(machineId: string) {
  return useQuery({
    queryKey: ['projects', 'machine', machineId],
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const list = await api.request<ProjectList>('GET', listPath(machineId), undefined, { signal })
      return list.items
    },
  })
}

export function useProject(id: string) {
  const query = useQuery({
    queryKey: ['projects', id],
    gcTime: 0,
    queryFn: async ({ signal }) => {
      try {
        return await api.request<Project>('GET', path(id), undefined, { signal })
      } catch (error) {
        // 404 要替换缓存中的项目，后续断网时不能再用旧项目打开会话。
        if (error instanceof ApiError && error.code === 'project_not_found') return null
        throw error
      }
    },
  })
  const { data, error, refetch } = query
  return {
    data,
    error: error ?? (data === null ? new ApiError('project_not_found', 404) : null),
    refetch,
  }
}

export function refreshProjects(client: QueryClient) {
  const filter = { queryKey: ['projects'] }
  // 第一次还没拿到数据时，光 invalidate 会复用旧请求。
  void client.cancelQueries(filter)
  void client.invalidateQueries(filter)
}

export function addProject(machineId: string, directory: string) {
  return api.request<Project>(
    'POST',
    listPath(machineId),
    { path: directory },
    { idempotent: true },
  )
}

export function renameProject(id: string, name: string) {
  return api.request<Project>('PATCH', path(id), { name })
}

export function removeProject(id: string) {
  return api.request<void>('DELETE', path(id))
}
