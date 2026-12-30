import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { HistoryView as SessionView } from './history.js'

function position(pane: HTMLElement, body: Element) {
  return body.getBoundingClientRect().top - pane.getBoundingClientRect().top
}

function content(row: Element) {
  return row.querySelector(':scope > :not(.na-day):not(.btn)') ?? row.lastElementChild!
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
  const row = rows[low] as HTMLElement
  const body = content(row)
  return {
    body,
    top: position(pane, body) + pane.scrollTop,
    key: row.dataset.rowKey,
    segment: row.dataset.segment,
    turn: row.dataset.turn,
  }
}

function start(pane: HTMLElement, row: HTMLElement) {
  pane.scrollTop += position(pane, content(row)) - 10
}

export function useReadingPosition(view: SessionView) {
  const pane = useRef<HTMLDivElement>(null)
  const anchor = useRef<ReturnType<typeof readingAt>>(undefined)
  const focused = useRef<{ node: HTMLElement; id: string; turn: string | undefined } | undefined>(
    undefined,
  )
  useLayoutEffect(() => {
    const el = pane.current!
    const focus = (event: FocusEvent) => {
      const node = event.target
      if (!(node instanceof HTMLElement)) return
      const row = node.closest<HTMLElement>('[data-segment]')
      focused.current =
        row?.dataset.segment && el.contains(row)
          ? { node, id: row.dataset.segment, turn: row.dataset.turn }
          : undefined
    }
    document.addEventListener('focusin', focus)
    return () => document.removeEventListener('focusin', focus)
  }, [])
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
    const card = pending.current && content(pending.current)
    const y = card ? position(el, card) : undefined
    setReview(y !== undefined && (y < -1 || y > el.clientHeight - 60))
  }, [])

  const restore = useCallback(() => {
    const el = pane.current!
    const saved = anchor.current
    const approval = el.querySelector<HTMLElement>('[data-pending]')
    const heading = (id: string, turn: string | undefined) => {
      if (!/^[1-9][0-9]*$/.test(id)) return
      const row = el.querySelector<HTMLElement>(`[data-heading="${id}"]`)
      if (row?.dataset.turn === turn) return row
    }
    // 正式结论保存会移走一段控件，不能把焦点落在页面开头。
    const last = focused.current
    if (last && !last.node.isConnected && document.activeElement === document.body) {
      const button = heading(last.id, last.turn)?.querySelector('button')
      focused.current = undefined
      button?.focus({ preventScroll: true })
    }
    if (saved && !el.contains(saved.body)) {
      const replacement = Array.from(el.querySelectorAll<HTMLElement>('[data-row-key]')).find(
        (row) => row.dataset.rowKey === saved.key,
      )
      if (replacement) saved.body = content(replacement)
      else if (saved.segment) {
        const parent = heading(saved.segment, saved.turn)
        if (parent) {
          saved.body = content(parent)
          saved.key = parent.dataset.rowKey
          saved.top = el.scrollTop
        }
      }
    }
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
    view.members,
    view.pending,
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
