import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { ApprovalLocation, SegmentRow, SegmentSummary, ToolRow } from '@nerveagents/protocol'
import {
  ChevronRight,
  CircleCheck,
  CircleHelp,
  CircleStop,
  CircleX,
  Clock3,
  LoaderCircle,
  WifiOff,
} from 'lucide-react'
import { visibleText } from './TimelineText.js'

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
  const parts: string[] = []
  function add(key: Statistic, n: number) {
    if (n) parts.push(statistic(t, key, n))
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
  return parts.join(' · ')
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

const icons = {
  pending: Clock3,
  running: LoaderCircle,
  succeeded: CircleCheck,
  failed: CircleX,
  cancelled: CircleStop,
  unknown: CircleHelp,
  stale: WifiOff,
}
export function ToolLine({
  row,
  online,
  jump,
  detail,
  children,
  ended,
}: {
  row: ToolRow
  online: boolean
  jump(loc: ApprovalLocation): void
  detail?(label: string): React.ReactNode
  children?: React.ReactNode
  ended?: boolean
}) {
  const { t } = useTranslation()
  const { summary, approvals, approvalCount } = row.body
  const [limit, show] = useState(4)
  const active = summary.status === 'pending' || summary.status === 'running'
  const status = active && ended ? 'unknown' : active && !online ? 'stale' : summary.status
  const Icon = icons[status]
  const action = t(`timeline.tools.action.${summary.action}`)
  const outcome =
    (status === 'stale' ? t(`timeline.tools.status.${summary.status}`) + ' · ' : '') +
    t(`timeline.tools.status.${status}`)
  const target = summary.path
    ? visibleText(summary.path)
    : summary.fileCount !== undefined
      ? t('timeline.tools.fileCount', { n: summary.fileCount })
      : undefined
  return (
    <div className="na-tool">
      <div className="na-tool-main">
        <span className={'na-tool-status ' + status}>
          <Icon size={15} aria-hidden className={status === 'running' ? 'spin' : undefined} />
          {outcome}
        </span>
        <span>{action}</span>
        {summary.path ? (
          <bdi>
            <code>{target}</code>
          </bdi>
        ) : (
          target && <span>{target}</span>
        )}
        {detail?.([action, target, outcome].filter(Boolean).join(' · '))}
        {children}
      </div>
      {approvals.length > 0 && (
        <div className="na-tool-links">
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
