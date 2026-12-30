import { memo, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { HistoryRecord, TurnCoverage, TurnEndBody, ToolRow } from '@nerveagents/protocol'
import {
  Bot,
  CodeXml,
  BookOpen,
  CircleAlert,
  CircleCheck,
  CircleStop,
  MessageSquareText,
} from 'lucide-react'
import { errorText } from '../api/errors.js'
import { SegmentHeading, ToolLine } from './ToolSegment.js'
import type { useToolDetail } from '../session/useToolDetail.js'
import { useSegments, type SegmentView } from '../session/useSegments.js'
import { Feedback, Loading } from './Feedback.js'
import { ApprovalCard } from './ApprovalCard.js'
import { MessageCopy } from './MessageCopy.js'
import { canFormat, TimelineText } from './TimelineText.js'
import './Timeline.css'

interface TimelineProps {
  records: HistoryRecord[]
  turns: ReadonlyMap<string, TurnCoverage>
  history?: SegmentView
  online?: boolean
  canAnswer?(id: string): boolean
  detail?: ReturnType<typeof useToolDetail>
  onDetailLayout?(): void
  messages: { turnId: string; messageId: string; text: string }[]
  currentTurn?: string | null
  disabled: boolean
  waiting: ReadonlySet<string>
  onAnswer: (approvalId: string, optionId: string) => void
}

function TurnEnd({ body, rejected }: { body: TurnEndBody; rejected: boolean }) {
  const { t } = useTranslation()
  const { durationMs, reason } = body
  const result = rejected ? 'rejected' : reason
  const Icon =
    reason === 'completed'
      ? CircleCheck
      : reason === 'failed' || reason === 'interrupted'
        ? CircleAlert
        : CircleStop
  const seconds = durationMs === undefined ? undefined : Math.floor(durationMs / 1000)
  return (
    <div className={'na-end ' + result}>
      <div>
        <Icon size={15} />
        <strong>{t(`timeline.${result}`)}</strong>
        {seconds !== undefined && (
          <span>
            {seconds >= 60
              ? t('timeline.minutes', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
              : t('timeline.seconds', { seconds })}
          </span>
        )}
      </div>
      {reason === 'interrupted' && <p>{t('timeline.interruptedHint')}</p>}
      {body.message && <TimelineText text={body.message} />}
    </div>
  )
}

type LiveMessage = TimelineProps['messages'][number] & { kind: 'live' }

const Entry = memo(function Entry({
  row,
  final,
  rejected,
}: {
  row: Exclude<HistoryRecord, { kind: 'approval' | 'segment' }> | LiveMessage
  final: boolean
  rejected: boolean
}) {
  const { t, i18n } = useTranslation()
  const [source, setSource] = useState(false)
  const stamp = row.kind !== 'live' && (
    <time dateTime={row.at}>
      {new Date(row.at).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' })}
    </time>
  )
  switch (row.kind) {
    case 'user_message':
      return (
        <article className="na-question">
          <header>
            <strong>{t('timeline.you')}</strong>
            {stamp}
            <MessageCopy text={row.body.text} />
          </header>
          <TimelineText text={row.body.text} />
        </article>
      )
    case 'live':
    case 'agent_message': {
      const live = row.kind === 'live'
      return (
        <article className={'na-agent' + (live ? ' na-live' : final ? ' na-final' : '')}>
          <header>
            <Bot size={18} />
            <strong>{t('timeline.agent')}</strong>
            <span>
              {t(live ? 'timeline.live' : final ? 'timeline.result' : 'timeline.progress')}
            </span>
            {stamp}
            {!live && (
              <div className="na-message-tools">
                {canFormat(row.body.text) && (
                  <button
                    data-layout
                    type="button"
                    className="na-message-tool"
                    title={t(source ? 'timeline.formatted' : 'timeline.source')}
                    aria-label={t(source ? 'timeline.formatted' : 'timeline.source')}
                    onClick={() => setSource(!source)}
                  >
                    {source ? <BookOpen size={16} /> : <CodeXml size={16} />}
                  </button>
                )}
                <MessageCopy text={row.body.text} />
              </div>
            )}
          </header>
          <TimelineText
            text={live ? row.text : row.body.text}
            markdown={!live && !source}
            live={live}
          />
          {!live && row.body.truncated && (
            <strong className="na-truncated">{t('timeline.truncated')}</strong>
          )}
        </article>
      )
    }
    case 'turn_end':
      return <TurnEnd body={row.body} rejected={rejected} />
    case 'notice': {
      const text = errorText(row.body.code, t)
      return (
        <article className="na-notice">
          <header>
            <CircleAlert size={18} />
            <strong>{t('timeline.notice')}</strong>
            {stamp}
          </header>
          <strong>{text.what}</strong>
          <p>
            {text.impact} {text.action}
          </p>
          {row.body.option && <strong>{t(`create.${row.body.option}`)}</strong>}
        </article>
      )
    }
  }
})

export function Timeline({
  records,
  messages,
  onAnswer,
  disabled,
  waiting,
  currentTurn,
  turns,
  history,
  online = true,
  canAnswer,
  detail,
  onDetailLayout,
}: TimelineProps) {
  const { t, i18n } = useTranslation()
  const { list, rows, open, toggle, after, jump, back, lost } = useSegments(records, history)
  // 不可读的行只展开本地说明，绝不借用上一次的详情，也不在恢复在线时自动发起读取。
  const [explanation, explain] = useState<ToolRow>()
  const current = detail?.selected
  useLayoutEffect(() => {
    if (current && !open.has(current.segmentId)) detail?.close()
  }, [current, detail, open])
  // 等高的详情或离线说明互换时，列表总高不变，ResizeObserver 不会通知。
  useLayoutEffect(() => {
    onDetailLayout?.()
  }, [current?.body.callKey, explanation, onDetailLayout])
  if (explanation && (!rows.includes(explanation) || !detail?.reason(explanation)))
    explain(undefined)
  const ended = useMemo(
    () => new Set(records.filter((row) => row.kind === 'turn_end').map((r) => r.turnId)),
    [records],
  )
  const days = useMemo(() => {
    const labels = new Map<string, string>()
    const format = new Intl.DateTimeFormat(i18n.language)
    let previous = ''
    for (const record of rows) {
      const at = Date.parse(record.at)
      if (!Number.isFinite(at)) continue
      const day = format.format(at)
      if (day !== previous) labels.set(record.recordId, day)
      previous = day
    }
    return labels
  }, [rows, i18n.language])
  if (!rows.length && !messages.length && history?.loading) return <Loading />
  if (!rows.length && !messages.length)
    return (
      <div className="empty na-no-messages">
        <MessageSquareText size={28} className="muted" />
        <h2>{t('timeline.empty')}</h2>
        <p className="muted">{t('timeline.emptyHint')}</p>
      </div>
    )

  const controls = (id: string, move: 'before' | 'after') => (
    <button
      className="btn"
      data-layout
      type="button"
      disabled={!history?.subscribed || history.members.get(id)?.loading}
      onClick={() => void history?.loadMembers(id, move)}
    >
      {t(move === 'before' ? 'timeline.tools.earlier' : 'timeline.tools.later')}
    </button>
  )

  function body(row: (typeof rows)[number] | LiveMessage) {
    const outcome = turns.get(row.turnId)?.body
    if (row.kind === 'segment') {
      const id = row.recordId
      const page = history?.members.get(id)
      const expanded = open.has(id)
      return (
        <div>
          <SegmentHeading row={row} expanded={expanded} online={online} toggle={() => toggle(id)} />
          {expanded && (
            <>
              {page?.loading && <small role="status">{t('timeline.tools.loading')}</small>}
              {page?.error && (
                <Feedback
                  error={page.error}
                  onRetry={() => void history?.loadMembers(id, 'refresh')}
                />
              )}
              {page?.hasBefore && controls(id, 'before')}
            </>
          )}
        </div>
      )
    }
    if (row.kind === 'tool_call') {
      const selected =
        current?.body.callKey === row.body.callKey &&
        current.recordId === row.recordId &&
        current.turnId === row.turnId &&
        current.segmentId === row.segmentId
      const reason = detail?.reason(row)
      const pane = selected ? detail?.pane : explanation === row && reason ? { reason } : undefined
      const origin = back?.target.recordId === row.recordId && back.from
      return (
        <ToolLine
          row={row}
          online={online}
          ended={ended.has(row.turnId)}
          jump={(loc) => void jump(loc)}
          pane={pane}
          reason={reason}
          refresh={selected ? detail?.refresh : undefined}
          toggle={() => {
            if (!detail) return
            if (pane || reason) {
              detail.close()
              explain(pane ? undefined : row)
              return
            }
            explain(undefined)
            detail.open(row)
          }}
        >
          {origin && (
            <button type="button" className="na-tool-link" onClick={() => void jump(origin)}>
              {t('timeline.tools.back')}
            </button>
          )}
        </ToolLine>
      )
    }
    if (row.kind === 'approval') {
      const { approvalId } = row.body
      const loc = row.segmentId
        ? { recordId: row.recordId, segmentId: row.segmentId, approvalId }
        : undefined
      const call = row.call
      const pending = row.body.state.status === 'pending'
      const checking = pending && history?.pendingPreview.has(approvalId)
      return (
        <div>
          {checking && <small role="status">{t('timeline.tools.checking')}</small>}
          <ApprovalCard
            body={row.body}
            onAnswer={onAnswer}
            disabled={
              disabled ||
              checking ||
              (currentTurn !== undefined && row.turnId !== currentTurn) ||
              canAnswer?.(approvalId) === false
            }
            waiting={waiting.has(approvalId) || !!row.answerCommandId}
          />
          <div className="na-tool-links">
            {loc &&
              pending &&
              (!open.has(loc.segmentId) ||
                !history?.members
                  .get(loc.segmentId)
                  ?.records.some((entry) => entry.recordId === loc.recordId)) && (
                <button type="button" onClick={() => void jump(loc)}>
                  {t('timeline.tools.locate')}
                </button>
              )}
            {call && (
              <button type="button" onClick={() => void jump(call, pending ? loc : undefined)}>
                {t('timeline.tools.call')}
              </button>
            )}
          </div>
        </div>
      )
    }
    return (
      <>
        {row.kind === 'turn_end' &&
          (outcome?.coverage === 'incomplete' || outcome?.coverage === 'legacy') && (
            <p className={'na-coverage ' + outcome.coverage}>
              {t(`timeline.tools.${outcome.coverage}`)}
            </p>
          )}
        <Entry
          row={row}
          final={row.kind === 'agent_message' && row.recordId === outcome?.finalRecordId}
          rejected={
            row.kind === 'turn_end' &&
            row.body.reason === 'cancelled' &&
            !!outcome?.rejectedApprovalId
          }
        />
      </>
    )
  }

  // 实时消息与正式记录用同一个键，段标题与首个成员用两个键。
  const all: ((typeof rows)[number] | LiveMessage)[] = [
    ...rows,
    ...messages.map((message) => ({ ...message, kind: 'live' as const })),
  ]
  return (
    <>
      {lost && <p role="alert">{t('timeline.tools.lost')}</p>}
      <ol ref={list} className="na-history" aria-label={t('timeline.history')}>
        {all.map((row, index) => {
          const segment = row.kind === 'segment'
          const id = row.kind === 'live' ? undefined : row.recordId
          const key =
            row.kind === 'agent_message' || row.kind === 'live'
              ? JSON.stringify([row.turnId, row.messageId])
              : row.kind === 'tool_call' || row.kind === 'approval'
                ? JSON.stringify([
                    row.kind,
                    id,
                    row.kind === 'tool_call' ? row.body.callKey : row.body.approvalId,
                  ])
                : row.kind + ':' + id
          const first = id && (!index || rows[index - 1]?.recordId !== id)
          const next = !segment && id ? after.get(id) : undefined
          const following = rows[index + 1]
          const connected =
            row.kind === 'tool_call' &&
            following?.kind === 'tool_call' &&
            row.segmentId === following.segmentId &&
            !next &&
            !days.has(following.recordId)
          const within = segment
            ? id
            : row.kind === 'tool_call' || row.kind === 'approval'
              ? row.segmentId
              : undefined
          return (
            <li
              key={key}
              data-row-key={key}
              data-connected={connected || undefined}
              data-record-id={segment ? undefined : id}
              data-segment={within}
              data-heading={segment ? id : undefined}
              data-turn={row.turnId}
              className={row.kind === 'tool_call' || segment ? 'na-compact' : undefined}
              tabIndex={row.kind === 'approval' || row.kind === 'tool_call' ? -1 : undefined}
              data-pending={
                row.kind === 'approval' &&
                row.body.state.status === 'pending' &&
                row.turnId === currentTurn
                  ? true
                  : undefined
              }
            >
              {first && history?.gapBefore === id && (
                <button
                  type="button"
                  data-layout
                  className="btn"
                  onClick={() => void history.loadOlder()}
                >
                  {t('timeline.tools.gap')}
                </button>
              )}
              {first && days.has(id) && <div className="na-day">{days.get(id)}</div>}
              {body(row)}
              {next && controls(next, 'after')}
            </li>
          )
        })}
      </ol>
      {currentTurn &&
        turns.get(currentTurn)?.body.coverage === 'incomplete' &&
        !rows.some((row) => row.turnId === currentTurn && row.kind === 'turn_end') && (
          <p className="na-coverage incomplete" role="status">
            {t('timeline.tools.incomplete')}
          </p>
        )}
    </>
  )
}
