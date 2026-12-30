import { useMemo, useSyncExternalStore } from 'react'
import { useLiveSocket } from '../app/live.js'
import { History, type HistoryView } from './history.js'

export function useHistorySession(sessionId: string): HistoryView {
  const socket = useLiveSocket()
  const history = useMemo(() => new History(sessionId, socket), [sessionId, socket])
  return useSyncExternalStore(history.connect, history.snapshot)
}
