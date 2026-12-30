import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type {
  ApprovalLocation,
  SegmentRow,
  SegmentSummary,
  ToolReadFailure,
  ToolRow,
} from '@nerveagents/protocol'
import {
  ChevronRight,
  BookOpen,
  SquarePen,
  SquareTerminal,
  Plug,
  Search,
  Users,
  Hourglass,
  Wrench,
  Image,
  FolderOpen,
  Globe,
  FlaskConical,
  CircleHelp,
  CircleStop,
  CircleX,
  Clock3,
  WifiOff,
} from 'lucide-react'
import type { Pane } from '../session/useToolDetail.js'
import { ToolDetail } from './ToolDetail.js'
import { toolHeading } from './toolHeading.js'

type Statistic =
  | 'calls'
  | 'approvals'
  | 'failed'
  | 'cancelled'
  | 'unknown'
  | 'running'
  | 'queued'
  | 'refused'
  | 'pending'
  | 'expired'
  | 'stale'
export function statistic(t: TFunction, name: Statistic, n: number) {
  return n === 1
    ? t(`timeline.tools.stats.${name}Single`, { n })
    : t(`timeline.tools.stats.${name}`, { n })
}

function totals(t: TFunction, body: SegmentSummary, online: boolean) {
  const parts: React.ReactNode[] = []
  function add(key: Statistic, n: number) {
    if (!n) return
    if (parts.length) parts.push(' · ')
    parts.push(
      <span key={key} className={key === 'failed' ? 'na-total-failed' : undefined}>
        {statistic(t, key, n)}
      </span>,
    )
  }
  add('calls', body.calls)
  add('approvals', body.approvals)
  add('failed', body.failed)
  add('cancelled', body.cancelled)
  add('unknown', body.unknown)
  if (online) {
    add('running', body.running)
    add('queued', body.queued)
  } else add('stale', body.running + body.queued)
  add('pending', body.pending)
  add('refused', body.refused)
  add('expired', body.expired)
  return parts
}

export function SegmentHeading({
  row,
  expanded,
  toggle,
  online,
}: {
  row: SegmentRow
  expanded: boolean
  toggle(): void
  online: boolean
}) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      data-layout
      aria-expanded={expanded}
      className="na-segment-toggle"
      onClick={toggle}
    >
      <ChevronRight size={16} aria-hidden />
      <span>{totals(t, row.body, online)}</span>
    </button>
  )
}

const statusIcons = {
  pending: Clock3,
  failed: CircleX,
  cancelled: CircleStop,
  unknown: CircleHelp,
  stale: WifiOff,
}
const actions = {
  read_file: BookOpen,
  change_file: SquarePen,
  run_command: SquareTerminal,
  git_status: SquareTerminal,
  run_test: FlaskConical,
  search: Search,
  external: Plug,
  delegate: Users,
  wait: Hourglass,
  other: Wrench,
}
const clock = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

export function ToolLine({
  row,
  online,
  jump,
  pane,
  reason,
  toggle,
  refresh,
  children,
  ended,
}: {
  row: ToolRow
  online: boolean
  jump(loc: ApprovalLocation): void
  pane?: Pane | undefined
  reason?: ToolReadFailure | undefined
  toggle?(): void
  refresh?: (() => void) | undefined
  children?: React.ReactNode
  ended?: boolean
}) {
  const { t } = useTranslation()
  const { summary, approvals, approvalCount } = row.body
  const [limit, show] = useState(4)
  const button = useRef<HTMLButtonElement>(null)
  const id = useId()
  const active = summary.status === 'pending' || summary.status === 'running'
  const status = active && ended ? 'unknown' : active && !online ? 'stale' : summary.status
  const State = status === 'running' || status === 'succeeded' ? undefined : statusIcons[status]
  const Action =
    summary.hint === 'view_image'
      ? Image
      : summary.hint === 'web_search'
        ? Globe
        : summary.hint === 'ls_files'
          ? FolderOpen
          : actions[summary.action]
  const action = t(`timeline.tools.action.${summary.action}`)
  const outcome = t(`timeline.tools.status.${status}`)
  const brief = toolHeading(t, summary)
  const { primary, secondary, directory, mono } = pane?.detail
    ? toolHeading(t, summary, pane.detail)
    : brief
  const when =
    brief.directory === undefined &&
    !brief.secondary &&
    !brief.mono &&
    !summary.hint &&
    Number.isFinite(Date.parse(row.at))
      ? clock.format(new Date(row.at))
      : undefined
  const target =
    brief.directory !== undefined
      ? brief.directory + brief.primary
      : [brief.primary === action ? undefined : brief.primary, brief.secondary]
          .filter(Boolean)
          .join(' ')
  const label = [
    action,
    target,
    when,
    status === 'stale' && t(`timeline.tools.status.${summary.status}`),
    outcome,
  ]
    .filter(Boolean)
    .join(' · ')
  const tip = pane ? t('detail.collapse') : reason ? t(`detail.reason.${reason}`) : t('detail.open')
  const name = label + ' · ' + tip
  return (
    <div
      className="na-tool"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !pane) return
        event.stopPropagation()
        event.preventDefault()
        toggle?.()
        button.current?.focus({ preventScroll: true })
        button.current?.scrollIntoView?.({ block: 'nearest' })
      }}
    >
      <button
        className="na-tool-main"
        ref={button}
        data-layout
        type="button"
        aria-expanded={!!pane}
        aria-label={name}
        title={name}
        aria-controls={pane ? id : undefined}
        onClick={toggle}
      >
        <span className={'na-tool-status ' + status} aria-hidden>
          {State ? <State size={15} /> : <span className={'na-tool-dot ' + status} />}
        </span>
        <Action size={17} strokeWidth={1.8} aria-hidden className="na-tool-kind" />
        <bdi
          className={'na-tool-title' + (mono ? ' mono' : '') + (directory ? ' path' : '')}
          dir="ltr"
        >
          {directory && <span className="na-tool-directory">{directory}</span>}
          <strong>{primary}</strong>
          {secondary && <span className="na-tool-sub">{secondary}</span>}
          {when && !mono && <time dateTime={row.at}>{when}</time>}
        </bdi>
        {State && <span className={'na-tool-outcome ' + status}>{outcome}</span>}
      </button>
      {pane && <ToolDetail id={id} label={label} pane={pane} refresh={refresh} />}
      {(children || approvals.length > 0) && (
        <div className="na-tool-links">
          {children}
          {approvals.slice(0, limit).map((loc, i) => (
            <button key={loc.approvalId} type="button" onClick={() => jump(loc)}>
              {t('timeline.tools.approval', { n: i + 1 })}
            </button>
          ))}
          {approvals.length > limit && (
            <button type="button" data-layout onClick={() => show((n) => n + 20)}>
              {t('timeline.tools.more')}
            </button>
          )}
          {approvalCount !== undefined && approvalCount > approvals.length && (
            <small>{t('timeline.tools.some', { n: approvalCount })}</small>
          )}
        </div>
      )}
    </div>
  )
}
