import { createContext, useContext, useSyncExternalStore } from 'react'
import type { LiveSocket } from '../api/ws.js'
import type { Me } from '@nerveagents/protocol'

export const AccountContext = createContext<{
  me: Me
  signOut: () => void
  live: LiveSocket
} | null>(null)

export function useAccount() {
  const account = useContext(AccountContext)
  if (!account) throw new Error('a signed-in page must be inside the shell')
  return account
}

export function useLiveSocket() {
  return useAccount().live
}

export function useConnectionStatus() {
  const live = useLiveSocket()
  return useSyncExternalStore(live.onStatus, live.getStatus)
}
