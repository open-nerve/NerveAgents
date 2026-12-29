import { useCallback, useLayoutEffect, useState } from 'react'
import { Navigate, useLocation } from 'react-router'
import { useQuery, useQueryClient, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Me } from '@nerveagents/protocol'
import { api, ApiError, onUnauthorized } from '../api/client.js'
import { Feedback, Loading } from '../components/Feedback.js'
import { Login } from '../pages/Login.js'
import { Shell } from './Shell.js'

const identity = ['me']

function CheckLogin() {
  const { data, error, refetch } = useQuery({
    queryKey: identity,
    queryFn: async ({ signal }) => {
      try {
        return await api.request<Me>('GET', '/me', undefined, { signal })
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 401) return null
        throw cause
      }
    },
    // 即使浏览器报告离线也要给出明确结果，不能让首次访问停在加载中。
    networkMode: 'always',
    staleTime: Infinity,
    retry: false,
  })
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            networkMode: 'always',
            retry: false,
            refetchOnWindowFocus: 'always',
            refetchOnReconnect: 'always',
          },
        },
      }),
  )
  const location = useLocation()
  const root = useQueryClient()
  const signOut = useCallback(() => {
    root.setQueryData(identity, null)
    client.clear()
  }, [root, client])
  useLayoutEffect(() => {
    if (!data) return
    // 另一个标签页重新登录后，旧请求的 401 可能迟到。共用的 Cookie
    // 可能已经更新，只核实身份，不重复写入。
    const controller = new AbortController()
    const { signal } = controller
    let checking = false
    const stop = onUnauthorized(() => {
      if (checking) return
      checking = true
      void api
        .request<Me>('GET', '/me', undefined, { signal })
        .catch((cause) => {
          if (!signal.aborted && cause instanceof ApiError && cause.status === 401) signOut()
        })
        .finally(() => {
          checking = false
        })
    })
    return () => {
      stop()
      controller.abort()
    }
  }, [data, signOut])
  if (error)
    return (
      <div className="center-stage">
        <Feedback error={error} onRetry={() => void refetch()} />
      </div>
    )
  if (data === undefined)
    return (
      <div className="center-stage">
        <Loading />
      </div>
    )
  if (!data) {
    if (location.pathname !== '/login')
      return <Navigate replace to="/login" state={{ from: location.pathname }} />
    return <Login onLogin={(me) => root.setQueryData(identity, me)} />
  }
  if (location.pathname === '/login') {
    const from: unknown = location.state?.from
    const path =
      typeof from === 'string' &&
      /^\/(machines|projects|sessions|settings)(\/|$)/.test(from) &&
      !from.includes('\\')
        ? from
        : '/machines'
    return <Navigate replace to={path} />
  }
  return (
    <QueryClientProvider client={client}>
      <Shell me={data} signOut={signOut} />
    </QueryClientProvider>
  )
}

// 登录和业务使用不同的缓存。退出时清掉业务缓存，仍能立刻响应登录状态。
export function AuthGuard() {
  const [client] = useState(() => new QueryClient())
  return (
    <QueryClientProvider client={client}>
      <CheckLogin />
    </QueryClientProvider>
  )
}
