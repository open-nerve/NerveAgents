import { useTranslation } from 'react-i18next'
import { CircleCheck, LoaderCircle, ShieldQuestion, WifiOff } from 'lucide-react'
import { statistic } from './ToolSegment.js'
import type { HistoryView } from '../session/history.js'

export function ActivityLine({
  view,
  offline,
  connected,
  canSend = true,
}: {
  view: Pick<
    HistoryView,
    | 'session'
    | 'subscribed'
    | 'loading'
    | 'refreshing'
    | 'error'
    | 'records'
    | 'turns'
    | 'hasMore'
    | 'gapBefore'
    | 'pending'
    | 'pendingRevision'
    | 'confirmed'
  >
  offline: boolean
  connected: boolean
  canSend?: boolean
}) {
  const { t } = useTranslation()
  const { session } = view
  const subscribed = connected && view.subscribed
  const turn = session?.currentTurn
  const waiting =
    turn?.status === 'awaiting_approval' ||
    !!(turn && view.pendingRevision && view.pending.some((p) => p.turnId === turn.id))
  if (
    !waiting &&
    !offline &&
    subscribed &&
    (view.loading || (view.refreshing && !view.confirmed) || view.error)
  )
    return view.error ? null : (
      <div className="activity" role="status">
        <LoaderCircle size={16} className="spin" />
        {t('chat.loadingHistory')}
      </div>
    )
  // 选项失效、正在提交或 Codex 不可用时，旁边已有原因，不能同时说可以发送。
  if (subscribed && !offline && !turn && !canSend) return null
  const busy = !!turn && !waiting && !offline && subscribed
  // 读到回合起点只能排除漏页，还须确认本回合的调用记录没有已知缺口。
  const complete =
    turn &&
    view.confirmed &&
    view.turns.get(turn.id)?.body.coverage === 'complete' &&
    !view.gapBefore &&
    (!view.hasMore || view.records.some((r) => r.turnId === turn.id && r.kind === 'user_message'))
  const running =
    busy && complete
      ? view.records.reduce(
          (n, r) => (r.kind === 'segment' && r.turnId === turn.id ? n + r.body.running : n),
          0,
        )
      : 0
  const Icon = offline
    ? WifiOff
    : !subscribed || busy
      ? LoaderCircle
      : waiting
        ? ShieldQuestion
        : CircleCheck
  return (
    <div className={'activity' + (offline || waiting ? ' attention' : '')} role="status">
      <Icon size={16} className={busy ? 'spin' : ''} />
      <span>
        {t(
          offline
            ? 'chat.offline'
            : !subscribed
              ? 'chat.disconnected'
              : waiting
                ? 'chat.waiting'
                : turn
                  ? 'chat.working'
                  : 'chat.ready',
        )}
      </span>
      {running > 0 && <span>{statistic(t, 'running', running)}</span>}
    </div>
  )
}
