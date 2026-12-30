import { useTranslation } from 'react-i18next'
import { CircleCheck, LoaderCircle, ShieldQuestion, WifiOff } from 'lucide-react'
import { visibleText } from './TimelineText.js'
import type { SessionView } from '../session/useSession.js'

export function ActivityLine({
  view,
  offline,
  connected,
  canSend = true,
}: {
  view: SessionView
  offline: boolean
  connected: boolean
  canSend?: boolean
}) {
  const { t } = useTranslation()
  const { session, activities } = view
  const subscribed = connected && view.subscribed
  const turn = session?.currentTurn
  if (!offline && subscribed && (view.loading || view.refreshing || view.error))
    return view.error ? null : (
      <div className="activity" role="status">
        <LoaderCircle size={16} className="spin" />
        {t('chat.loadingHistory')}
      </div>
    )
  // 选项失效、正在提交或 Codex 不可用时，旁边已有原因，不能同时说可以发送。
  if (subscribed && !offline && !turn && !canSend) return null
  const waiting = turn?.status === 'awaiting_approval'
  const busy = !!turn && !waiting && !offline && subscribed
  const tool = busy && activities.at(-1)
  const title = tool && visibleText(tool.title)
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
      {title && (
        <span className="current-tool" title={title}>
          <bdi>{title}</bdi>
        </span>
      )}
    </div>
  )
}
