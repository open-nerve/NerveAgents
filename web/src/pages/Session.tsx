import { useLayoutEffect, useRef } from 'react'
import { useToolDetail } from '../session/useToolDetail.js'
import { DetailButton, ToolDetail } from '../components/ToolDetail.js'
import { useReadingPosition } from '../session/useReadingPosition.js'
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
import { useHistorySession } from '../session/useHistorySession.js'
import type { HistoryView as SessionView } from '../session/history.js'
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
  const view = useHistorySession(id)
  if (view.mismatch && !view.session) return <Back />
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
  machine,
  view,
  actions,
  online,
}: {
  view: SessionView
  machine: Machine
  actions: ReturnType<typeof useActions>
  online: boolean
}) {
  const { t } = useTranslation()
  const { pane, scroll, away, review, latest, inspect, remember } = useReadingPosition(view)
  const detail = useToolDetail(view, machine, online, useLiveSocket())
  const origin = useRef<{ button: HTMLElement; segment: string; generation: number } | undefined>(
    undefined,
  )
  useLayoutEffect(() => {
    const saved = origin.current
    if (!saved || detail.pane) return
    origin.current = undefined
    if (saved.generation !== view.generation) return
    const heading = pane.current?.querySelector<HTMLElement>(
      `[data-heading="${saved.segment}"] button`,
    )
    const target = saved.button.isConnected ? saved.button : (heading ?? pane.current)
    target?.focus({ preventScroll: true })
  }, [detail.pane, pane, view.generation])
  function older() {
    remember()
    void view.loadOlder()
  }
  return (
    <div className="history-wrap">
      <div
        ref={pane}
        className="history-pane"
        onScroll={scroll}
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest('button[data-layout]'))
            remember()
        }}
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
        <Timeline
          records={view.records}
          turns={view.turns}
          detail={(row, label) => (
            <DetailButton
              label={label}
              reason={detail.reason(row)}
              open={(button) => {
                origin.current = { button, segment: row.segmentId, generation: view.generation }
                detail.open(row)
              }}
            />
          )}
          history={view}
          online={online}
          canAnswer={actions.canAnswer}
          messages={view.messages}
          onAnswer={actions.answer}
          disabled={!online}
          currentTurn={view.session?.currentTurn?.id ?? null}
          waiting={actions.waiting}
        />
      </div>
      {detail.pane && (
        <ToolDetail pane={detail.pane} refresh={detail.refresh} close={detail.close} />
      )}
      {(away || review) && (
        <div className="history-nav">
          {review && (
            <button type="button" className="btn" onClick={inspect}>
              {t('chat.pending')}
            </button>
          )}
          {away && (
            <button type="button" className="btn" onClick={latest}>
              <ArrowDown size={16} />
              {t('chat.bottom')}
            </button>
          )}
        </div>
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
  const ready = online && !view.loading && !!view.confirmed && !view.error
  const { blocked } = codexStatus(machine)
  const actions = useActions({
    history: view,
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
      <History machine={machine} view={view} actions={actions} online={online} />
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
        {view.pendingError && (
          <Feedback error={view.pendingError} onRetry={() => void view.refresh()} />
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
          pauseSend={view.refreshing}
          epoch={view.epoch}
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
