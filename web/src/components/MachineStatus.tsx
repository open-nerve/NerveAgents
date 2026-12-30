import { useTranslation } from 'react-i18next'
import { ArrowUpCircle, WifiOff } from 'lucide-react'
import type { Machine } from '@nerveagents/protocol'
import { codexStatus, needsEdgeUpgrade } from '../api/machines.js'
import { useAccount } from '../app/live.js'

export function Status({ machine, stale }: { machine: Machine; stale: boolean }) {
  const { t } = useTranslation()
  if (stale) return <span className="status-badge">{t('machines.unknown')}</span>
  return (
    <span className={'status-badge ' + machine.status}>
      <span className={'dot ' + machine.status} />
      {t(`machines.${machine.status}`)}
    </span>
  )
}

export function MachineFacts({ machine, detail = false }: { machine: Machine; detail?: boolean }) {
  const { t, i18n } = useTranslation()
  const { agent, blocked, unverified } = codexStatus(machine)
  const unknown = t('machines.unknown')
  const signed = agent?.signedIn
  const login =
    signed === undefined ? unknown : t(signed ? 'machines.signedIn' : 'machines.signedOut')
  const version =
    agent?.installed === false ? t('machines.notInstalled') : (agent?.version ?? unknown)
  const last = machine.lastSeenAt
    ? new Date(machine.lastSeenAt).toLocaleString(i18n.language)
    : t('machines.none')
  return (
    <dl className={'facts' + (detail ? ' detailed' : '')}>
      {detail && (
        <div>
          <dt>{t('machines.platform')}</dt>
          <dd>{machine.os ? [machine.os.platform, machine.os.arch].join(' · ') : unknown}</dd>
        </div>
      )}
      {detail && (
        <div>
          <dt>{t('machines.hostname')}</dt>
          <dd>{machine.os?.hostname ?? unknown}</dd>
        </div>
      )}
      <div>
        <dt>{t('machines.edge')}</dt>
        <dd>{machine.edgeVersion ?? unknown}</dd>
      </div>
      <div>
        <dt>{t('machines.codex')}</dt>
        <dd>
          {version}
          {unverified && <small>{t('machines.unverified')}</small>}
          {blocked === 'agent_version_too_old' && (
            <small>{t('machines.oldCli', { minimum: agent?.minVersion ?? unknown })}</small>
          )}
        </dd>
      </div>
      <div>
        <dt>{t('machines.login')}</dt>
        <dd>{login}</dd>
      </div>
      {(detail || machine.status === 'offline') && (
        <div>
          <dt>{t('machines.lastSeen')}</dt>
          <dd>{last}</dd>
        </div>
      )}
    </dl>
  )
}

export function MachineAdvice({ machine, detail = false }: { machine: Machine; detail?: boolean }) {
  const { me } = useAccount()
  const { t } = useTranslation()
  return (
    <>
      {detail && machine.status === 'offline' && (
        <div className="caution">
          <WifiOff size={18} />
          {t('machines.offlineHint')}
        </div>
      )}
      {needsEdgeUpgrade(machine, me.edgeVersion) && (
        <div className="upgrade">
          <ArrowUpCircle size={18} />
          <div>
            <strong>
              {machine.status === 'needs_upgrade'
                ? t('machines.required')
                : t('machines.upgrade', { version: me.edgeVersion })}
            </strong>
            {machine.status === 'needs_upgrade' && (
              <div>
                {t('machines.run')} <code dir="ltr">nerveagents-edge upgrade</code>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
