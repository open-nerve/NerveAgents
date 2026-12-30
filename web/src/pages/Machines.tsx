import { useState } from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, Monitor, Network, Plus } from 'lucide-react'
import { useMachineConnection, useMachines } from '../api/machines.js'
import { MachineAdvice, MachineFacts, Status } from '../components/MachineStatus.js'
import { AddMachineDialog, EnrollCodes } from '../components/AddMachineDialog.js'
import { Feedback, Loading } from '../components/Feedback.js'
import './machines.css'

export function Machines() {
  const { t } = useTranslation()
  const { data: machines, error, refetch, isFetchedAfterMount } = useMachines()
  const connected = useMachineConnection() === 'online'
  const [adding, setAdding] = useState(false)
  const empty = machines?.length === 0
  const add = (
    <button className="btn primary" onClick={() => setAdding(true)}>
      <Plus size={18} />
      {t('machines.add')}
    </button>
  )
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>{t('nav.machines')}</h1>
          <p className="muted">{t('machines.subtitle')}</p>
        </div>
        {machines && !empty && add}
      </header>
      {error && <Feedback error={error} onRetry={() => void refetch()} />}
      {machines ? (
        empty ? (
          <section className="panel empty machine-empty">
            <span className="empty-art">
              <Network strokeWidth={1.65} size={34} />
            </span>
            <h2>{t('machines.empty')}</h2>
            <p className="muted">{t('machines.emptyHint')}</p>
            {add}
            <p className="muted prerequisite">{t('machines.emptyNeed')}</p>
          </section>
        ) : (
          <ul className="machine-list">
            {machines.map((machine) => (
              <li className="panel box" key={machine.id}>
                <div className="box-title">
                  <div className="machine-icon">
                    <Monitor size={22} />
                  </div>
                  <h2>
                    <Link to={'/machines/' + encodeURIComponent(machine.id)}>
                      <bdi>{machine.name}</bdi>
                    </Link>
                  </h2>
                  <Status machine={machine} stale={!connected || !!error || !isFetchedAfterMount} />
                  <ArrowUpRight className="muted" size={18} />
                </div>
                <MachineFacts machine={machine} />
                <MachineAdvice machine={machine} />
              </li>
            ))}
          </ul>
        )
      ) : (
        !error && <Loading />
      )}
      <EnrollCodes />
      {adding && <AddMachineDialog onClose={() => setAdding(false)} />}
    </>
  )
}
