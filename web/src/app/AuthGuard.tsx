import { useCallback, useLayoutEffect, useState, useRef } from 'react'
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
  const location = useLocation()
  const root = useQueryClient()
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
  return <SignedIn me={data} />
}

// 每次登录创建独立的业务缓存。退出后，已发出的写请求可能晚到，
// 它们的回调不能把旧数据写进新登录，也不能让新登录退出。
function SignedIn({ me }: { me: Me }) {
  const active = useRef(false)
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
  const root = useQueryClient()
  const signOut = useCallback(() => {
    if (!active.current) return
    root.setQueryData(identity, null)
    client.clear()
  }, [root, client])
  useLayoutEffect(() => {
    // 另一个标签页重新登录后，旧请求的 401 可能迟到。共用的 Cookie
    // 可能已经更新，只核实身份，不重复写入。
    active.current = true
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
      active.current = false
      stop()
      controller.abort()
    }
  }, [signOut])
  return (
    <QueryClientProvider client={client}>
      <Shell me={me} signOut={signOut} />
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
