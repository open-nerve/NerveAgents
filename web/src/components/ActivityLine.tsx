import { useTranslation } from 'react-i18next'
import { CircleCheck, LoaderCircle, ShieldQuestion, WifiOff } from 'lucide-react'
import type { SessionView } from '../session/useSession.js'

export function ActivityLine({
  view,
  offline,
  connected,
}: {
  view: SessionView
  offline: boolean
  connected: boolean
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
  const waiting = turn?.status === 'awaiting_approval'
  const busy = !!turn && !waiting && !offline && subscribed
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
      {busy && activities.length > 0 && (
        <span className="current-tool" title={activities.at(-1)?.title}>
          <bdi>{activities.at(-1)?.title}</bdi>
        </span>
      )}
    </div>
  )
}
