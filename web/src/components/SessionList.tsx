import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight, MessageSquareText, MessagesSquare } from 'lucide-react'
import type { Machine, Project, Session } from '@nerveagents/protocol'
import { codexStatus } from '../api/machines.js'
import { useSessions } from '../api/sessions.js'
import { Feedback, Loading } from './Feedback.js'
import { NewSession, NewSessionBlock } from './NewSessionDialog.js'
import { ResourceActions } from './ResourceActions.js'
import './SessionList.css'

type Props = { project: Project; machine: Machine; connected: boolean }
type Page = { page: number; dialog?: { id: string; order: string[] } }
const pageSize = 40

function TurnState({ row, online }: { row: Session; online: boolean }) {
  const { t } = useTranslation()
  if (!row.currentTurn) return null
  const status = !online
    ? 'unknown'
    : row.currentTurn.status === 'awaiting_approval'
      ? 'approval'
      : 'running'
  return <span className={'session-state ' + status}>{t(`lists.${status}`)}</span>
}

function List({ project, machine, connected }: Props) {
  const { t, i18n } = useTranslation()
  const { query, edit } = useSessions(project.id)
  const online = connected && machine.status === 'online' && !query.isError && !query.isFetching
  const heading = useRef<HTMLHeadingElement>(null)
  const rows = query.data
  const count = rows?.length ?? 0
  const [view, setView] = useState<Page>({ page: 0 })
  const last = Math.max(0, Math.ceil(count / pageSize) - 1)
  const page = Math.min(last, view.page)
  const start = page * pageSize
  function move(next: number) {
    setView({ page: next })
    heading.current?.focus()
  }
  // 改名期间若插入一条新会话，原来的最后一行可能移到下一页。保持
  // 对话框所在页的行顺序，以免卸载表单。关闭后跟到该会话的新位置。
  const dialog = view.dialog
  const index = dialog && rows ? rows.findIndex((row) => row.id === dialog.id) : -1
  let shown = rows?.slice(start, start + pageSize) ?? []
  if (dialog && rows && index >= 0) {
    const latest = new Map(rows.map((row) => [row.id, row]))
    shown = dialog.order.flatMap((id) => latest.get(id) ?? [])
  }
  function pin(id: string, open: boolean) {
    if (open) setView({ page, dialog: { id, order: shown.map((row) => row.id) } })
    else
      setView((previous) =>
        previous.dialog?.id === id
          ? { page: index < 0 ? page : Math.floor(index / pageSize) }
          : previous,
      )
  }
  const format = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <section className="session-list">
      <header>
        <h2 tabIndex={-1} ref={heading}>
          {t('lists.title')}
        </h2>
        <NewSession
          project={project}
          machine={machine}
          connected={connected && !query.isError}
          onCreated={() => setView({ page: 0 })}
        />
      </header>
      <NewSessionBlock machine={machine} />
      {query.error && <Feedback error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <Loading />}
      {rows && count === 0 && !query.error && (
        <div className="panel empty">
          <span className="empty-art">
            <MessagesSquare size={30} strokeWidth={1.65} />
          </span>
          <h3>{t('lists.empty')}</h3>
          <p className="muted">
            {t(codexStatus(machine).blocked ? 'lists.offlineHint' : 'lists.hint')}
          </p>
        </div>
      )}
      {rows && count > 0 && (
        <ul className="panel">
          {shown.map((row) => {
            const title = row.title ?? t('lists.untitled')
            return (
              <li key={row.id}>
                <MessageSquareText size={19} className="session-icon" />
                <div className="session-item">
                  <Link to={'/sessions/' + encodeURIComponent(row.id)}>
                    <bdi>{title}</bdi>
                  </Link>
                  <div className="session-summary">
                    <span>
                      {t('machines.codex')}
                      {row.chosenOptions.model && (
                        <>
                          {' '}
                          · <bdi>{row.chosenOptions.model}</bdi>
                        </>
                      )}
                    </span>
                    <time dateTime={row.updatedAt}>{format.format(new Date(row.updatedAt))}</time>
                  </div>
                </div>
                <TurnState online={online} row={row} />
                <ResourceActions
                  paused={!connected || query.isError}
                  compact
                  onDialogChange={(open) => pin(row.id, open)}
                  name={title}
                  label={t('lists.label')}
                  title={t('lists.rename')}
                  confirm={t('lists.confirm', { title })}
                  impact={
                    <div>
                      <p>
                        {t('lists.createdAt', {
                          time: new Date(row.createdAt).toLocaleString(i18n.language),
                        })}
                      </p>
                      <p>{t('lists.impact')}</p>
                    </div>
                  }
                  rename={(title) => edit(row, { title })}
                  remove={() => edit(row, 'delete')}
                  deleteLabel={t('common.delete')}
                />
              </li>
            )
          })}
        </ul>
      )}
      {last > 0 && (
        <nav aria-label={t('lists.pages')}>
          <span className="muted" aria-live="polite">
            {t('lists.range', {
              start: start + 1,
              end: Math.min(start + pageSize, count),
              total: count,
            })}
          </span>
          <button
            className="btn"
            type="button"
            disabled={page === 0}
            onClick={() => move(page - 1)}
          >
            <ChevronLeft size={16} />
            {t('lists.previous')}
          </button>
          <button
            className="btn"
            type="button"
            disabled={page === last}
            onClick={() => move(page + 1)}
          >
            {t('lists.next')}
            <ChevronRight size={16} />
          </button>
        </nav>
      )}
    </section>
  )
}

export function SessionList(props: Props) {
  return <List key={props.project.id} {...props} />
}
