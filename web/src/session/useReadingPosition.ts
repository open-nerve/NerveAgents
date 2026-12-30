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
  return atRow(pane, rows[low] as HTMLElement)
}

function atRow(pane: HTMLElement, row: HTMLElement) {
  const body = content(row)
  return {
    body,
    top: position(pane, body) + pane.scrollTop,
    offset: position(pane, body),
    id: row.dataset.recordId,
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
  // 换代先移除旧内容。等待核对时只留定位信息，不保留旧行及其正文。
  const bookmark = useRef<
    | {
        key: string | undefined
        id: string | undefined
        turn: string | undefined
        segment: string | undefined
        focus: string | undefined
        offset: number
        soughtMain?: boolean
        soughtMember?: boolean
      }
    | undefined
  >(undefined)
  const epoch = useRef(view.epoch)
  const focused = useRef<
    | { node: HTMLElement; id: string; turn: string | undefined; trigger: HTMLButtonElement | null }
    | undefined
  >(undefined)
  useLayoutEffect(() => {
    const el = pane.current!
    const focus = (event: FocusEvent) => {
      const node = event.target
      if (!(node instanceof HTMLElement)) return
      const row = node.closest<HTMLElement>('[data-segment]')
      focused.current =
        row?.dataset.segment && el.contains(row)
          ? {
              node,
              id: row.dataset.segment,
              turn: row.dataset.turn,
              trigger: row.querySelector<HTMLButtonElement>('.na-tool-main'),
            }
          : undefined
    }
    const cancel = () => {
      bookmark.current = undefined
    }
    const events = ['wheel', 'touchmove', 'pointerdown', 'keydown']
    for (const name of events) el.addEventListener(name, cancel)
    document.addEventListener('focusin', focus)
    return () => {
      for (const name of events) el.removeEventListener(name, cancel)
      document.removeEventListener('focusin', focus)
    }
  }, [])
  const pending = useRef<HTMLElement | null>(null)
  const restored = useRef<number | null>(null)
  const [away, setAway] = useState(false)
  const [review, setReview] = useState(false)

  const measure = useCallback((keepAnchor = false) => {
    if (bookmark.current) return
    const el = pane.current!
    const above = el.scrollHeight - el.scrollTop - el.clientHeight > 40
    if (!above) anchor.current = undefined
    else if (!keepAnchor || !anchor.current) anchor.current = readingAt(el)
    if (anchor.current) anchor.current.offset = position(el, anchor.current.body)
    setAway(above)
    const card = pending.current && content(pending.current)
    const y = card ? position(el, card) : undefined
    setReview(y !== undefined && (y < -1 || y > el.clientHeight - 60))
  }, [])

  const restore = useCallback(() => {
    const el = pane.current
    if (!el || bookmark.current) return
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
      const trigger = last.trigger?.isConnected ? last.trigger : undefined
      const button = trigger ?? heading(last.id, last.turn)?.querySelector('button')
      focused.current = undefined
      button?.focus({ preventScroll: true })
      if (trigger) trigger.scrollIntoView?.({ block: 'nearest' })
    }
    if (saved && !el.contains(saved.body)) {
      const replacement = Array.from(el.querySelectorAll<HTMLElement>('[data-row-key]')).find(
        (row) => row.dataset.rowKey === saved.key && row.dataset.turn === saved.turn,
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

  useLayoutEffect(() => {
    const el = pane.current!
    const saved = anchor.current
    if (
      epoch.current !== view.epoch ||
      (view.loading && !view.records.length && saved && !el.contains(saved.body))
    ) {
      epoch.current = view.epoch
      if (saved && saved.turn) {
        const { id, segment, key, turn, offset } = saved
        bookmark.current = {
          id,
          segment,
          key,
          turn,
          offset,
          focus: focused.current?.node.closest<HTMLElement>('[data-row-key]')?.dataset.rowKey,
        }
      }
      anchor.current = undefined
      focused.current = undefined
      pending.current = null
    }
    const mark = bookmark.current
    if (!mark) return
    if (view.error || view.removed || view.mismatch) {
      bookmark.current = undefined
      return
    }
    if (!view.confirmed || view.loadingOlder) return
    const { id, segment, key, turn, offset } = mark
    const target = segment ?? id
    if (
      target &&
      !mark.soughtMain &&
      view.hasMore &&
      !view.records.some((r) => r.recordId === target)
    ) {
      mark.soughtMain = true
      void view.locate(target)
      return
    }
    const group =
      segment &&
      view.records.find((r) => r.kind === 'segment' && r.recordId === segment && r.turnId === turn)
    if (segment && id && group && group.kind === 'segment') {
      const members = view.members.get(segment)
      if (!members && !view.pending.some((r) => r.recordId === id)) {
        // 手动展开必须先核对首行。上次打开的是未折叠段时也要先取到它。
        void view.loadMembers(segment)
        return
      }
      if (members?.loading) return
      if (
        members &&
        !members.error &&
        !mark.soughtMember &&
        BigInt(id) <= BigInt(group.body.lastRecordId) &&
        !members.records.some((r) => r.recordId === id) &&
        (members.hasBefore || members.hasAfter)
      ) {
        mark.soughtMember = true
        void view.locate(id, segment)
        return
      }
    }
    bookmark.current = undefined
    const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-row-key]')).filter(
      (r) => r.dataset.turn === turn,
    )
    const row = rows.find(
      (r) => r.dataset.rowKey === key && r.dataset.segment === segment && r.dataset.recordId === id,
    )
    if (!row) {
      // 离线时结论收起了原段。核对同一成员后才退到这一段的概括。
      const entry = segment && view.members.get(segment)?.records.find((r) => r.recordId === id)
      if (
        entry &&
        JSON.stringify([
          entry.kind,
          id,
          entry.kind === 'tool_call' ? entry.body.callKey : entry.body.approvalId,
        ]) === key
      ) {
        const heading = rows.find((r) => r.dataset.heading === segment)
        if (heading) {
          start(el, heading)
          anchor.current = readingAt(el)
          if (mark.focus && document.activeElement === document.body)
            heading.querySelector('button')?.focus({ preventScroll: true })
        }
      }
      return
    }
    const body = content(row)
    el.scrollTop += Math.round(position(el, body)) - Math.round(offset)
    anchor.current = readingAt(el)
    if (mark.focus && document.activeElement === document.body)
      rows.find((r) => r.dataset.rowKey === mark.focus)?.focus({ preventScroll: true })
  }, [view])
  const empty =
    !view.records.length &&
    !view.messages.length &&
    !view.pending.length &&
    !view.pendingPreview.size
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
    view.pendingPreview,
    view.loading,
    view.loadingOlder,
    view.session?.currentTurn?.id,
  ])

  return {
    pane,
    restore,
    away,
    review,
    scroll() {
      // 补页和修正滚动位置也会触发 scroll。只在读者自己移动时另选正文。
      if (pane.current!.scrollTop !== restored.current) measure()
      restored.current = null
    },
    remember(control?: Element) {
      bookmark.current = undefined
      const el = pane.current!
      const row = control?.closest<HTMLElement>('li[data-record-id]')
      if (!control?.matches('.na-tool-main') || !row) {
        anchor.current = readingAt(el)
        return
      }
      // 切换详情时，上一条长输出会消失。以本次点击行为准，并给下方的详情留出阅读空间。
      const saved = atRow(el, row)
      if (control.getAttribute('aria-expanded') === 'false') {
        const position = Math.max(
          6,
          Math.min(saved.offset, el.clientHeight - Math.min(180, el.clientHeight * 0.65)),
        )
        saved.top += position - saved.offset
      }
      anchor.current = saved
      restored.current = el.scrollTop
    },
    latest() {
      bookmark.current = undefined
      const el = pane.current!
      el.focus({ preventScroll: true })
      el.scrollTop = el.scrollHeight
      measure()
    },
    inspect() {
      bookmark.current = undefined
      const row = pending.current
      if (!row) return
      row.focus({ preventScroll: true })
      start(pane.current!, row)
      measure()
    },
  }
}
