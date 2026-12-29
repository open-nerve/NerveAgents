import { createContext, useContext, useRef, useState, useLayoutEffect, type ReactNode } from 'react'
import type { ChangePasswordRequest, Me } from '@nerveagents/protocol'
import { api, ApiError } from '../api/client.js'
import { useAccount } from './live.js'

type Result =
  | { type: 'idle' | 'password' | 'logout' | 'changed' | 'verify' | 'logoutUnknown' }
  | { type: 'passwordError' | 'logoutError'; error: unknown }

interface Changes {
  result: Result
  change: (passwords: ChangePasswordRequest) => void
  logout: () => void
  reset: () => void
}

const Context = createContext<Changes | null>(null)
export function useChanges() {
  const changes = useContext(Context)
  if (!changes) throw new Error('account settings must be inside the shell')
  return changes
}

// 这两个操作成功时中心只返回 204。没收到完整答复不能假定操作失败。
async function post(
  path: '/password' | '/logout',
  signal: AbortSignal,
  body?: ChangePasswordRequest,
) {
  const response = await api.request<void>('POST', path, body, { signal })
  if (response !== undefined) throw new ApiError('command_result_unknown')
}

function unknown(error: unknown) {
  return error instanceof ApiError && error.code === 'command_result_unknown'
}

// 页面来回切换时也只发一次请求。仅保存操作状态，密码不进 React 状态或查询缓存。
export function AccountChanges({ children }: { children: ReactNode }) {
  const { signOut } = useAccount()
  const pending = useRef<AbortController | null>(null)
  // 退出答复会清除 Cookie。登录失效时在下一次登录前中止旧请求，
  // 不能只忽略旧页面的回调。切换业务页面不会卸载这个组件。
  useLayoutEffect(() => () => pending.current?.abort(), [])
  const [result, setResult] = useState<Result>({ type: 'idle' })
  async function change(passwords: ChangePasswordRequest) {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setResult({ type: 'password' })
    try {
      await post('/password', request.signal, passwords)
      setResult({ type: 'changed' })
    } catch (error) {
      if (request.signal.aborted) return
      setResult(unknown(error) ? { type: 'verify' } : { type: 'passwordError', error })
    } finally {
      pending.current = null
    }
  }
  async function logout() {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setResult({ type: 'logout' })
    try {
      await post('/logout', request.signal)
      signOut()
    } catch (error) {
      if (request.signal.aborted) return
      if (!unknown(error)) {
        setResult({ type: 'logoutError', error })
        return
      }
      // Cookie 可能已失效。只读取当前登录状态，不能再次提交退出。
      try {
        await api.request<Me>('GET', '/me', undefined, { signal: request.signal })
      } catch (check) {
        if (request.signal.aborted) return
        if (check instanceof ApiError && check.status === 401) {
          signOut()
          return
        }
      }
      setResult({ type: 'logoutUnknown' })
    } finally {
      pending.current = null
    }
  }
  const reset = () => {
    if (!pending.current) setResult({ type: 'idle' })
  }
  return <Context.Provider value={{ result, change, logout, reset }}>{children}</Context.Provider>
}
