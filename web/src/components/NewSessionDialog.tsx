import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus } from 'lucide-react'
import type { Project, Machine, ChosenOptions } from '@nerveagents/protocol'
import { usePageActive } from '../app/usePageActive.js'
import { ApiError } from '../api/client.js'
import { codexStatus } from '../api/machines.js'
import { startSession, projectOptions } from '../api/newSession.js'
import { Feedback, Loading } from './Feedback.js'
import { Dialog } from './Dialog.js'
import { available, OptionsBar, selected } from './OptionsBar.js'

export function NewSessionBlock({ machine }: { machine: Machine }) {
  const { t } = useTranslation()
  const { blocked } = codexStatus(machine)
  if (machine.status === 'needs_upgrade')
    return <div className="caution">{t('machines.required')}</div>
  return blocked ? <Feedback error={new ApiError(blocked, 409)} /> : null
}

interface CreateProps {
  project: Project
  machine: Machine
  connected: boolean
  onCreated?: () => void
}

export function NewSession(props: CreateProps) {
  return <Create key={props.project.id} {...props} />
}

function Create({ project, machine, connected, onCreated }: CreateProps) {
  const { t } = useTranslation()
  const [stage, setStage] = useState<'closed' | 'selecting' | 'submitted'>('closed')
  const blocked = !connected || !!codexStatus(machine).blocked
  // 选项会随机器变化。已提交的请求即使掉线也要等结果，以免重复创建。
  if (blocked && stage === 'selecting') setStage('closed')
  return (
    <>
      <button
        type="button"
        className="btn primary"
        disabled={blocked}
        onClick={() => {
          if (stage === 'closed') setStage('selecting')
        }}
      >
        <Plus size={18} />
        {t('create.open')}
      </button>
      {stage !== 'closed' && (
        <NewSessionDialog
          project={project}
          close={() => setStage('closed')}
          onSubmit={() => setStage('submitted')}
          onRejected={() => setStage('selecting')}
          verify={() => onCreated?.()}
          blocked={blocked}
        />
      )}
    </>
  )
}

function NewSessionDialog({
  project,
  close,
  onSubmit,
  onRejected,
  verify,
  blocked,
}: {
  project: Project
  close: () => void
  onSubmit: () => void
  onRejected: () => void
  verify: () => void
  blocked: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const client = useQueryClient()
  const active = usePageActive()
  const [choices, setChoices] = useState<ChosenOptions>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const unknown = error instanceof ApiError && error.code === 'command_result_unknown'
  const {
    data,
    error: readError,
    refetch,
    isFetching,
  } = useQuery({
    // 创建请求跨过机器重连时仍要等回信，但不能用断线前的旧选项重试。
    queryKey: ['new-session-options', project.id, blocked],
    enabled: !blocked && !unknown,
    queryFn: ({ signal }) => projectOptions(project.id, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const options = data && selected(data, choices)
  const valid = data && available(data, choices)
  const refreshList = () => {
    const filter = { queryKey: ['sessions', project.id] }
    // 第一次请求可能还没收到回复，核对时不能复用这份创建前的列表。
    void client.cancelQueries(filter)
    void client.invalidateQueries(filter)
  }
  const create = async () => {
    if (blocked || busy || unknown || !valid || !options || isFetching || readError) return
    setError(undefined)
    onSubmit()
    setBusy(true)
    try {
      const session = await startSession(project.id, options)
      refreshList()
      if (active.current) {
        close()
        await navigate('/sessions/' + encodeURIComponent(session.id))
      }
    } catch (cause) {
      setError(cause)
      if (cause instanceof ApiError && cause.code === 'command_result_unknown') {
        if (active.current) verify()
        refreshList()
      } else onRejected()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title={t('create.open')} onClose={close} busy={busy}>
      <p className="muted">{t('create.hint', { project: project.name })}</p>
      {unknown ? (
        <div className="caution" role="alert">
          {t('create.check')}
        </div>
      ) : (
        <>
          {readError ? (
            <Feedback error={readError} onRetry={() => void refetch()} />
          ) : !data || isFetching ? (
            <Loading />
          ) : (
            <>
              {options && Object.keys(options).length > 0 ? (
                <OptionsBar
                  options={data}
                  chosenOptions={choices}
                  disabled={busy}
                  onChange={(id, value) => setChoices((prev) => ({ ...prev, [id]: value }))}
                />
              ) : (
                <p className="hint">{t('create.defaults')}</p>
              )}
              {data.mode && <p className="hint">{t('create.disclaimer')}</p>}
              {!valid && (
                <p role="alert" className="field-error">
                  {t('create.missing')}
                </p>
              )}
            </>
          )}
          {error !== undefined && <Feedback error={error} />}
        </>
      )}
      <footer>
        <button type="button" className="btn" onClick={close} disabled={busy}>
          {t(unknown ? 'create.viewList' : 'common.cancel')}
        </button>
        {data && !unknown && !readError && (
          <button
            type="button"
            className="btn primary"
            disabled={blocked || busy || !valid || isFetching}
            onClick={() => void create()}
          >
            {t(busy ? 'create.saving' : 'create.submit')}
          </button>
        )}
      </footer>
    </Dialog>
  )
}
