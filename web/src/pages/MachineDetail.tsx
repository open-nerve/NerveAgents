import { ProjectList } from '../components/ProjectList.js'
import { usePageActive } from '../app/usePageActive.js'
import { Link, useNavigate, useParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Monitor } from 'lucide-react'
import {
  forgetMachine,
  renameMachine,
  removeMachine,
  useMachine,
  useMachineConnection,
} from '../api/machines.js'
import { MachineAdvice, MachineFacts, Status } from '../components/MachineStatus.js'
import { ResourceActions } from '../components/ResourceActions.js'
import { Feedback, Loading } from '../components/Feedback.js'
import './machines.css'

export function MachineDetail() {
  const { machineId = '' } = useParams()
  return <Detail key={machineId} id={machineId} />
}

function Detail({ id }: { id: string }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const active = usePageActive()
  const client = useQueryClient()
  const { data: machine, error, refetch, isFetchedAfterMount } = useMachine(id)
  const connection = useMachineConnection(id)
  const back = (
    <Link className="back" to="/machines">
      <ArrowLeft size={17} />
      {t('machines.all')}
    </Link>
  )
  if (error && !machine)
    return (
      <>
        {back}
        <Feedback error={error} onRetry={() => void refetch()} />
      </>
    )
  if (!machine || !isFetchedAfterMount) return <Loading />
  return (
    <>
      {back}
      {error && <Feedback error={error} onRetry={() => void refetch()} />}
      <header className="page-heading">
        <div className="box-title">
          <span className="machine-icon">
            <Monitor size={22} />
          </span>
          <h1>
            <bdi>{machine.name}</bdi>
          </h1>
          <Status machine={machine} stale={connection !== 'online' || !!error} />
        </div>
        <ResourceActions
          paused={!!error}
          name={machine.name}
          label={t('machines.label')}
          title={t('machines.rename')}
          confirm={t('machines.confirm', { name: machine.name })}
          impact={t('machines.impact')}
          rename={async (name) => {
            await renameMachine(id, name)
            await client.invalidateQueries({ queryKey: ['machines'] })
          }}
          remove={async () => {
            await removeMachine(id)
            forgetMachine(client, id)
            if (active.current) await navigate('/machines', { replace: true })
            void client.invalidateQueries({ queryKey: ['machines'] })
          }}
        />
      </header>
      <section className="panel box">
        <MachineFacts machine={machine} detail />
        <MachineAdvice machine={machine} detail />
      </section>
      <ProjectList machine={machine} connection={error ? 'stale' : connection} />
    </>
  )
}
