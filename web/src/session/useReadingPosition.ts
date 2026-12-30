import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { SessionView } from './useSession.js'

function position(pane: HTMLElement, body: Element) {
  return body.getBoundingClientRect().top - pane.getBoundingClientRect().top
}

// 日期分隔可能随上翻移到另一条记录。记住正文的位置，不把分隔或加载按钮算在内。
function readingAt(pane: HTMLElement) {
  const rows = pane.querySelector('.na-history')?.children
  if (!rows?.length) return
  const top = pane.getBoundingClientRect().top
  let low = 0
  let high = rows.length - 1
  while (low < high) {
    const mid = (low + high) >>> 1
    if (rows[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1
    else high = mid
  }
  const body = rows[low]!.lastElementChild!
  return { body, top: position(pane, body) + pane.scrollTop }
}

function start(pane: HTMLElement, row: HTMLElement) {
  pane.scrollTop += position(pane, row.lastElementChild!) - 10
}

export function useReadingPosition(view: SessionView) {
  const pane = useRef<HTMLDivElement>(null)
  const anchor = useRef<ReturnType<typeof readingAt>>(undefined)
  const pending = useRef<HTMLElement | null>(null)
  const restored = useRef<number | null>(null)
  const [away, setAway] = useState(false)
  const [review, setReview] = useState(false)

  const measure = useCallback((keepAnchor = false) => {
    const el = pane.current!
    const above = el.scrollHeight - el.scrollTop - el.clientHeight > 40
    if (!above) anchor.current = undefined
    else if (!keepAnchor || !anchor.current) anchor.current = readingAt(el)
    setAway(above)
    const card = pending.current?.lastElementChild
    const y = card ? position(el, card) : undefined
    setReview(y !== undefined && (y < -1 || y > el.clientHeight - 60))
  }, [])

  const restore = useCallback(() => {
    const el = pane.current!
    const saved = anchor.current
    const approval = el.querySelector<HTMLElement>('[data-pending]')
    const keep = saved && el.contains(saved.body)
    if (keep) {
      // 导航出现时面板变矮。位置没变也写 scrollTop 会中断 Home、End 的连续滚动。
      const top = position(el, saved.body) + el.scrollTop
      const delta = top - saved.top
      if (Math.abs(delta) >= 0.5) {
        el.scrollTop += delta
        saved.top = top
      }
    } else if (approval && approval !== pending.current) {
      // 首次到达长审批先看实际影响，不直接跳到允许按钮。
      start(el, approval)
    } else {
      el.scrollTop = el.scrollHeight
    }
    pending.current = approval
    restored.current = el.scrollTop
    measure(keep)
  }, [measure])

  const empty = !view.records.length && !view.messages.length
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const el = pane.current!
    const observer = new ResizeObserver(restore)
    observer.observe(el)
    const list = el.querySelector('.na-history')
    if (list) observer.observe(list)
    return () => observer.disconnect()
  }, [empty, restore])
  useLayoutEffect(restore, [
    restore,
    view.records,
    view.messages,
    view.loading,
    view.loadingOlder,
    view.session?.currentTurn?.id,
  ])

  return {
    pane,
    away,
    review,
    scroll() {
      // 补页和修正滚动位置也会触发 scroll。只在读者自己移动时另选正文。
      if (pane.current!.scrollTop !== restored.current) measure()
      restored.current = null
    },
    remember() {
      anchor.current = readingAt(pane.current!)
    },
    latest() {
      const el = pane.current!
      el.focus({ preventScroll: true })
      el.scrollTop = el.scrollHeight
      measure()
    },
    inspect() {
      const row = pending.current
      if (!row) return
      row.focus({ preventScroll: true })
      start(pane.current!, row)
      measure()
    },
  }
}
