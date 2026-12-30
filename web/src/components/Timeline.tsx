import { memo, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TimelineRecord, TurnEndBody } from '@nerveagents/protocol'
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
import { answeredOption } from './approvalChoice.js'
import { ApprovalCard } from './ApprovalCard.js'
import { MessageCopy } from './MessageCopy.js'
import { canFormat, TimelineText } from './TimelineText.js'
import './Timeline.css'

interface TimelineProps {
  records: TimelineRecord[]
  messages: { turnId: string; messageId: string; text: string }[]
  currentTurn?: string | null
  disabled: boolean
  waiting: ReadonlySet<string>
  onAnswer: (approvalId: string, optionId: string) => void
}

// 按中心记录编号顺序推导结果。上翻取得更早的审批，或迟来的答复更新状态时要重新计算。
function outcomes(records: TimelineRecord[]) {
  const lastMessage = new Map<string, number>()
  const refused = new Set<string>()
  const results = new Set<number>()
  const rejections = new Set<number>()
  for (const row of records) {
    if (row.kind === 'agent_message') lastMessage.set(row.turnId, row.id)
    if (row.kind === 'approval') {
      const choice = answeredOption(row.body)
      if (choice?.kind.startsWith('reject_')) refused.add(row.turnId)
      else refused.delete(row.turnId)
    }
    if (row.kind === 'turn_end') {
      const last = lastMessage.get(row.turnId)
      if (row.body.reason === 'completed' && last !== undefined) results.add(last)
      if (row.body.reason === 'cancelled' && refused.has(row.turnId)) rejections.add(row.id)
    }
  }
  return { results, rejections }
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
  row: Exclude<TimelineRecord, { kind: 'approval' }> | LiveMessage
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
}: TimelineProps) {
  const { t, i18n } = useTranslation()
  const days = useMemo(() => {
    const labels = new Map<number, string>()
    const format = new Intl.DateTimeFormat(i18n.language)
    let previous = ''
    for (const record of records) {
      const at = Date.parse(record.at)
      if (!Number.isFinite(at)) continue
      const day = format.format(at)
      if (day !== previous) labels.set(record.id, day)
      previous = day
    }
    return labels
  }, [records, i18n.language])
  const { results, rejections } = useMemo(() => outcomes(records), [records])
  if (!records.length && !messages.length)
    return (
      <div className="empty na-no-messages">
        <MessageSquareText size={28} className="muted" />
        <h2>{t('timeline.empty')}</h2>
        <p className="muted">{t('timeline.emptyHint')}</p>
      </div>
    )
  // 实时消息和正式记录共用同一行，保存后保留读者的展开状态和滚动位置。
  const rows: (TimelineRecord | LiveMessage)[] = [
    ...records,
    ...messages.map((message) => ({ ...message, kind: 'live' as const })),
  ]
  return (
    <ol className="na-history" aria-label={t('timeline.history')}>
      {rows.map((row) => (
        <li
          key={
            row.kind === 'agent_message' || row.kind === 'live'
              ? JSON.stringify([row.turnId, row.messageId])
              : row.id
          }
          data-record-id={row.kind === 'live' ? undefined : row.id}
          tabIndex={row.kind === 'approval' ? -1 : undefined}
          data-pending={
            row.kind === 'approval' &&
            row.body.state.status === 'pending' &&
            row.turnId === currentTurn
              ? true
              : undefined
          }
        >
          {row.kind !== 'live' && days.has(row.id) && (
            <div className="na-day">{days.get(row.id)}</div>
          )}
          {row.kind === 'approval' ? (
            <ApprovalCard
              body={row.body}
              onAnswer={onAnswer}
              disabled={disabled || (currentTurn !== undefined && row.turnId !== currentTurn)}
              waiting={waiting.has(row.body.approvalId)}
            />
          ) : (
            <Entry
              row={row}
              final={row.kind === 'agent_message' && results.has(row.id)}
              rejected={row.kind === 'turn_end' && rejections.has(row.id)}
            />
          )}
        </li>
      ))}
    </ol>
  )
}
