import { SessionList } from '../components/SessionList.js'
import { Link, useParams, useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Folder } from 'lucide-react'
import type { Project } from '@nerveagents/protocol'
import { usePageActive } from '../app/usePageActive.js'
import { useMachine, useMachineConnection } from '../api/machines.js'
import { refreshProjects, removeProject, renameProject, useProject } from '../api/projects.js'
import { ResourceActions } from '../components/ResourceActions.js'
import { Status } from '../components/MachineStatus.js'
import { Feedback, Loading } from '../components/Feedback.js'
import '../components/projects.css'

export function ProjectDetail() {
  const { projectId = '' } = useParams()
  const { t } = useTranslation()
  const { data, error, refetch } = useProject(projectId)
  if (error && !data)
    return (
      <>
        <Link to="/machines" className="back">
          <ArrowLeft size={17} />
          {t('machines.all')}
        </Link>
        <Feedback error={error} onRetry={() => void refetch()} />
      </>
    )
  // 刷新失败时保留已有页面，正在提交的新建请求还需要展示最终结果。
  return data ? (
    <Detail
      key={projectId}
      project={data}
      projectError={error}
      retryProject={() => void refetch()}
    />
  ) : (
    <Loading />
  )
}

function Detail({
  project,
  projectError,
  retryProject,
}: {
  project: Project
  projectError: Error | null
  retryProject: () => void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const navigate = useNavigate()
  const active = usePageActive()
  const { data: machine, error, refetch, isFetchedAfterMount } = useMachine(project.machineId)
  const problem = projectError ?? error
  const connected = useMachineConnection(project.machineId) === 'online' && !problem
  const back = '/machines/' + encodeURIComponent(project.machineId)
  if (error && !machine)
    return (
      <>
        <Link to="/machines" className="back">
          <ArrowLeft size={17} />
          {t('machines.all')}
        </Link>
        <Feedback error={error} onRetry={() => void refetch()} />
      </>
    )
  if (!machine || !isFetchedAfterMount) return <Loading />
  return (
    <>
      <Link to={back} className="back project-back">
        <ArrowLeft size={17} />
        <bdi>{machine.name}</bdi>
      </Link>
      {problem && (
        <Feedback
          error={problem}
          onRetry={() => {
            if (projectError) retryProject()
            if (error) void refetch()
          }}
        />
      )}
      <header className="page-heading">
        <div className="box-title">
          <span className="machine-icon">
            <Folder size={22} />
          </span>
          <h1>
            <bdi>{project.name}</bdi>
          </h1>
          <Status machine={machine} stale={!connected} />
        </div>
        <ResourceActions
          paused={!!problem}
          name={project.name}
          label={t('projects.label')}
          title={t('projects.rename')}
          confirm={t('projects.confirm', { name: project.name })}
          impact={
            <>
              {t('projects.impact')}
              <code className="project-path" dir="ltr">
                {project.path}
              </code>
            </>
          }
          rename={async (name) => {
            try {
              await renameProject(project.id, name)
            } finally {
              refreshProjects(client)
            }
          }}
          remove={async () => {
            try {
              await removeProject(project.id)
              if (active.current) await navigate(back, { replace: true })
            } finally {
              refreshProjects(client)
            }
          }}
        />
      </header>
      <div className="panel project-directory">
        <span>{t('projects.path')}</span>
        <code className="project-path" dir="ltr">
          {project.path}
        </code>
      </div>
      <SessionList project={project} machine={machine} connected={connected} />
    </>
  )
}
