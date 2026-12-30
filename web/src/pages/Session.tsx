import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight } from 'lucide-react'
import type { Machine, Project, Session as SessionData } from '@nerveagents/protocol'
import { ApiError } from '../api/client.js'
import { useProject } from '../api/projects.js'
import { codexStatus, useMachine, useMachineConnection } from '../api/machines.js'
import { projectOptions } from '../api/newSession.js'
import { useLiveSocket } from '../app/live.js'
import { useSession, type SessionView } from '../session/useSession.js'
import { useActions } from '../session/useActions.js'
import { Status } from '../components/MachineStatus.js'
import { Timeline } from '../components/Timeline.js'
import { ActivityLine } from '../components/ActivityLine.js'
import { available } from '../components/OptionsBar.js'
import { Composer, OperationFeedback } from '../components/Composer.js'
import { Feedback, Loading } from '../components/Feedback.js'
import './session.css'

function Back() {
  const { t } = useTranslation()
  return (
    <Link className="back" to="/machines">
      <ArrowLeft size={17} />
      {t('machines.all')}
    </Link>
  )
}

export function Session() {
  const { sessionId = '' } = useParams()
  return <Reader key={sessionId} id={sessionId} />
}

function Reader({ id }: { id: string }) {
  const view = useSession(id)
  if (view.removed)
    return (
      <>
        <Back />
        <Feedback error={new ApiError('session_not_found', 404)} />
      </>
    )
  if (!view.session)
    return (
      <>
        <Back />
        {view.error ? (
          <Feedback error={view.error} onRetry={() => void view.refresh()} />
        ) : (
          <Loading />
        )}
      </>
    )
  return <ProjectContext session={view.session} view={view} />
}
interface Props {
  session: SessionData
  view: SessionView
}
function ProjectContext(props: Props) {
  const { data, error, refetch } = useProject(props.session.projectId)
  if (!data)
    return (
      <>
        <Back />
        {error ? <Feedback error={error} onRetry={() => void refetch()} /> : <Loading />}
      </>
    )
  return (
    <MachineContext
      {...props}
      project={data}
      projectError={error}
      retryProject={() => void refetch()}
    />
  )
}

function MachineContext({
  projectError,
  retryProject,
  ...props
}: Props & { project: Project; projectError: Error | null; retryProject: () => void }) {
  const { data, error, refetch, isFetchedAfterMount } = useMachine(props.project.machineId)
  if (!data)
    return (
      <>
        <Back />
        {error ? <Feedback error={error} onRetry={() => void refetch()} /> : <Loading />}
      </>
    )
  // 切换会话时两次订阅之间可能漏掉机器推送，等本次加载或推送确认后再使用缓存。
  if (!isFetchedAfterMount) return <Loading />
  return (
    <Chat
      {...props}
      machine={data}
      resourceError={projectError ?? error}
      retry={() => {
        if (projectError) retryProject()
        if (error) void refetch()
      }}
    />
  )
}

function History({
  view,
  actions,
  online,
}: {
  view: SessionView
  actions: ReturnType<typeof useActions>
  online: boolean
}) {
  const { t } = useTranslation()
  const pane = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ row: Element; top: number } | null>(null)
  const follow = useRef(true)
  const [away, setAway] = useState(false)
  function scroll() {
    const el = pane.current!
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60
    follow.current = near
    setAway(!near)
  }
  function older() {
    const el = pane.current!
    const first = el.querySelector('[data-record-id]')
    if (first)
      anchor.current = { row: first, top: first.getBoundingClientRect().top + el.scrollTop }
    void view.loadOlder()
  }
  useLayoutEffect(() => {
    const el = pane.current!
    const previous = anchor.current
    if (previous && !view.loadingOlder) {
      anchor.current = null
      // 等待期间读者也可能滚动，只补上新插入的高度。
      const delta = previous.row.getBoundingClientRect().top + el.scrollTop - previous.top
      el.scrollTop += delta
      scroll()
    } else if (!previous && follow.current) {
      // 长审批先显示命令和实际影响。不能把读者直接送到“允许”按钮。
      const approval = el.querySelector('[data-pending]')
      el.scrollTop = approval
        ? Math.max(
            0,
            approval.getBoundingClientRect().top -
              el.getBoundingClientRect().top +
              el.scrollTop -
              10,
          )
        : el.scrollHeight
    }
  }, [view.loadingOlder, view.messages, view.records, view.loading])
  return (
    <div className="history-wrap">
      <div
        ref={pane}
        className="history-pane"
        onScroll={scroll}
        role="region"
        aria-label={t('timeline.history')}
        tabIndex={0}
      >
        {view.hasMore && (
          <button
            className="btn earlier"
            disabled={view.loadingOlder || view.refreshing || !!view.error || !view.subscribed}
            onClick={older}
          >
            <ArrowUp size={15} />
            {t(view.loadingOlder ? 'common.loading' : 'chat.earlier')}
          </button>
        )}
        {view.olderError && <Feedback error={view.olderError} onRetry={older} />}
        {view.loading ? (
          <Loading />
        ) : (
          <Timeline
            records={view.records}
            messages={view.messages}
            onAnswer={actions.answer}
            disabled={!online}
            currentTurn={view.session?.currentTurn?.id ?? null}
            waiting={actions.waiting}
          />
        )}
      </div>
      {away && (
        <button
          className="btn latest"
          onClick={() => {
            const el = pane.current!
            el.scrollTop = el.scrollHeight
            scroll()
          }}
        >
          <ArrowDown size={16} />
          {t('chat.bottom')}
        </button>
      )}
    </div>
  )
}

function Chat({
  view,
  session,
  machine,
  project,
  resourceError,
  retry,
}: Props & { machine: Machine; project: Project; resourceError: Error | null; retry: () => void }) {
  const { t } = useTranslation()
  const socket = useLiveSocket()
  const connected = useMachineConnection(machine.id) === 'online'
  const offline = connected && machine.status !== 'online'
  const online = connected && view.subscribed && !offline && !resourceError
  const ready = online && !view.loading && !view.refreshing && !view.error
  const { blocked } = codexStatus(machine)
  const actions = useActions({
    records: view.records,
    session,
    online,
    socket,
    refresh: view.refresh,
    applyOptions: view.applyOptions,
  })
  const fetchOptions = online && !blocked && !session.options
  const initial = useQuery({
    // 掉线时离开原查询并取消读取，重连后不能复用掉线前仍在路上的权限选项。
    queryKey: ['session-options', session.id, project.id, fetchOptions],
    queryFn: ({ signal }) => projectOptions(project.id, signal),
    enabled: fetchOptions,
    retry: false,
    refetchOnWindowFocus: false,
    gcTime: 0,
  })
  const options = session.options ?? initial.data
  const invalid = !!options && !available(options, session.chosenOptions)
  const canSend =
    ready &&
    !blocked &&
    !view.loading &&
    !view.error &&
    !!options &&
    (!fetchOptions || (!initial.isFetching && !initial.error))
  return (
    <div className="chat">
      <header className="chat-head">
        <div>
          <div className="chat-path">
            <Link to={'/machines/' + encodeURIComponent(machine.id)}>
              <bdi>{machine.name}</bdi>
            </Link>
            <ChevronRight size={14} />
            <Link to={'/projects/' + encodeURIComponent(project.id)} title={project.path}>
              <bdi>{project.name}</bdi>
            </Link>
            <ChevronRight size={14} />
            {t('machines.codex')}
          </div>
          <h1>
            <bdi>{session.title ?? t('lists.untitled')}</bdi>
          </h1>
        </div>
        <Status machine={machine} stale={!connected || !!resourceError} />
      </header>
      <History view={view} actions={actions} online={ready} />
      <div className="conversation-controls">
        {resourceError ? (
          <Feedback error={resourceError} onRetry={retry} />
        ) : (
          <ActivityLine
            view={view}
            offline={offline}
            connected={connected}
            canSend={canSend && !invalid && !actions.sending && !actions.changing}
          />
        )}
        {view.error && <Feedback error={view.error} onRetry={() => void view.refresh()} />}
        {blocked && connected && !offline && <Feedback error={new ApiError(blocked, 409)} />}
        {fetchOptions &&
          (initial.error ? (
            <Feedback error={initial.error} onRetry={() => void initial.refetch()} />
          ) : (
            initial.isPending && <p className="muted">{t('chat.noOptions')}</p>
          ))}
        <OperationFeedback
          actions={actions}
          enabled={canSend}
          invalid={invalid}
          running={!!session.currentTurn}
        />
        <Composer
          session={session}
          actions={actions}
          options={options}
          online={online}
          canSend={canSend}
          invalid={invalid}
        />
      </div>
    </div>
  )
}
