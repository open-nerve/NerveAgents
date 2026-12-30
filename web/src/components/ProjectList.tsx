import { useId, useState } from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Folder, FolderOpen, Plus } from 'lucide-react'
import type { Machine } from '@nerveagents/protocol'
import type { LiveStatus } from '../api/ws.js'
import { useProjects } from '../api/projects.js'
import { AddProjectDialog } from './AddProjectDialog.js'
import { Feedback, Loading } from './Feedback.js'
import './projects.css'

export function ProjectList({
  machine,
  connection,
}: {
  machine: Machine
  connection: LiveStatus | 'stale'
}) {
  const { t } = useTranslation()
  const hint = useId()
  const [adding, setAdding] = useState(false)
  const { data, error, refetch } = useProjects(machine.id)
  const reason =
    connection === 'stale'
      ? t('common.networkImpact')
      : connection !== 'online'
        ? t(`nav.${connection}`)
        : machine.status === 'online'
          ? undefined
          : t(machine.status === 'offline' ? 'projects.offline' : 'projects.upgrade')
  return (
    <section className="project-list">
      <header>
        <h2>{t('projects.title')}</h2>
        <button
          className="btn primary"
          disabled={!!reason}
          aria-describedby={reason ? hint : undefined}
          onClick={() => setAdding(true)}
        >
          <Plus size={18} />
          {t('projects.add')}
        </button>
      </header>
      {reason && (
        <p className="muted project-reason" id={hint}>
          {reason}
        </p>
      )}
      {error ? (
        <Feedback error={error} onRetry={() => void refetch()} />
      ) : !data ? (
        <Loading />
      ) : !data.length ? (
        <div className="panel empty">
          <FolderOpen className="muted" size={30} />
          <h3>{t('projects.empty')}</h3>
          <p className="muted">{t('projects.emptyHint')}</p>
        </div>
      ) : (
        <ul className="panel">
          {data.map((project) => (
            <li key={project.id}>
              <Link to={'/projects/' + encodeURIComponent(project.id)}>
                <Folder size={21} />
                <div>
                  <h3>
                    <bdi>{project.name}</bdi>
                  </h3>
                  <code className="project-path" dir="ltr">
                    {project.path}
                  </code>
                </div>
                <ChevronRight className="muted" size={18} />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {adding && (
        <AddProjectDialog machine={machine} reason={reason} onClose={() => setAdding(false)} />
      )}
    </section>
  )
}
