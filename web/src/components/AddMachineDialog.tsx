import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, Clock3, Copy, KeyRound, ShieldAlert } from 'lucide-react'
import type { CreatedEnrollCode, EnrollCode, EnrollCodeList } from '@nerveagents/protocol'
import { api, ApiError } from '../api/client.js'
import { Dialog } from './Dialog.js'
import { Feedback, Loading } from './Feedback.js'
import './AddMachineDialog.css'

const path = '/enroll-codes'
const queryKey = ['enroll-codes']
type Command = Pick<CreatedEnrollCode, 'id' | 'installCommand' | 'expiresAt'>
type Status = EnrollCode['status']

function seconds(expiresAt: string, now: number) {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000))
}

function remaining(total: number) {
  const pair = (n: number) => String(n).padStart(2, '0')
  return pair(Math.floor(total / 60)) + ':' + pair(total % 60)
}

// 列表共用一个时钟。后台标签页恢复后按绝对时间重算，不累计计时器的误差。
function useClock(until: number) {
  const [now, setNow] = useState(Date.now)
  const active = now < until
  useEffect(() => {
    if (!active) return
    const tick = () => setNow((previous) => Math.max(previous, Date.now()))
    const timer = setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [active])
  return now
}

// 查询的选项也会进入缓存，因此这里只接收编号和失效时间。
function useCodes(id?: string, expiresAt?: string) {
  return useQuery({
    queryKey,
    queryFn: ({ signal }) => api.request<EnrollCodeList>('GET', path, undefined, { signal }),
    refetchInterval(query) {
      const items = query.state.data?.items
      if (id && expiresAt) {
        const row = items?.find((item) => item.id === id)
        const unused = !row || row.status === 'unused'
        return unused && seconds(expiresAt, Date.now()) > 3 ? 3000 : false
      }
      return items?.some(
        (row) => row.status === 'unused' && seconds(row.expiresAt, Date.now()) > 15,
      )
        ? 15000
        : false
    },
  })
}

// 最后一次轮询到失效之间，机器仍可能接入。先停用复制，再核实一次。
// 取消到期前发出的旧请求，面板和对话框共用这次新请求。
function useFinalCheck(expiredAt: number) {
  const client = useQueryClient()
  const started = useRef(0)
  const [checked, setChecked] = useState(0)
  useEffect(() => {
    if (expiredAt <= started.current) return
    started.current = expiredAt
    void client
      .cancelQueries({ queryKey })
      .then(() => client.invalidateQueries({ queryKey }, { cancelRefetch: false }))
      .then(() => setChecked(expiredAt))
  }, [client, expiredAt])
  return expiredAt > checked
}

function finalStatus(error: unknown): Status | undefined {
  if (!(error instanceof ApiError)) return
  switch (error.code) {
    case 'enroll_code_used':
      return 'used'
    case 'enroll_code_revoked':
      return 'revoked'
    case 'enroll_code_expired':
      return 'expired'
  }
}

function Revoke({ id, onFinish }: { id: string; onFinish?: (status: Status) => void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const [confirm, setConfirm] = useState(false)
  const revoke = useMutation({
    mutationFn: () => api.request<void>('DELETE', path + '/' + encodeURIComponent(id)),
    networkMode: 'always',
    gcTime: 0,
    async onSettled(_, error) {
      const status = error ? finalStatus(error) : 'revoked'
      if (status) {
        onFinish?.(status)
        // 作废和使用可能同时发生。迟到的列表不能把已经用过的码恢复为可用。
        await client.cancelQueries({ queryKey })
        const updated = client.setQueryData<EnrollCodeList>(
          queryKey,
          (prev) =>
            prev && {
              items: prev.items.map((item) => (item.id === id ? { ...item, status } : item)),
            },
        )
        if (!updated) void client.invalidateQueries({ queryKey })
      } else {
        void client.invalidateQueries({ queryKey })
      }
    },
  })
  if (!confirm)
    return (
      <button type="button" className="btn codes-revoke" onClick={() => setConfirm(true)}>
        {t('codes.revoke')}
      </button>
    )
  return (
    <div className="codes-confirm">
      <p>{t('codes.warning')}</p>
      {revoke.error && <Feedback error={revoke.error} />}
      <div>
        <button
          type="button"
          className="btn"
          disabled={revoke.isPending}
          onClick={() => {
            revoke.reset()
            setConfirm(false)
          }}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn danger"
          disabled={revoke.isPending}
          onClick={() => revoke.mutate()}
        >
          {t(revoke.isPending ? 'codes.revoking' : 'codes.confirm')}
        </button>
      </div>
    </div>
  )
}

function Install({ command }: { command: Command }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const list = useCodes(command.id, command.expiresAt)
  const [finished, setFinished] = useState<Status>()
  const status =
    finished ?? list.data?.items.find((row) => row.id === command.id)?.status ?? 'unused'
  const now = useClock(status === 'unused' ? Date.parse(command.expiresAt) : 0)
  const left = seconds(command.expiresAt, now)
  const checking = useFinalCheck(status === 'unused' && !left ? Date.parse(command.expiresAt) : 0)
  const [copy, setCopy] = useState<'idle' | 'done' | 'manual'>('idle')
  const copyCommand = async () => {
    if (!seconds(command.expiresAt, Date.now())) return
    try {
      await navigator.clipboard.writeText(command.installCommand)
      setCopy('done')
    } catch {
      setCopy('manual')
    }
  }
  useEffect(() => {
    if (status === 'used') void client.invalidateQueries({ queryKey: ['machines'] })
  }, [client, status])

  if (status === 'unused' && !left) {
    if (checking || list.isFetching) return <Loading />
    if (list.error) return <Feedback error={list.error} onRetry={() => void list.refetch()} />
  }
  if (status !== 'unused' || !left) {
    const end = status === 'unused' ? 'expired' : status
    return (
      <div className="codes-final" role="status">
        <strong>{t(`codes.${end}`)}</strong>
        <p>{t(end === 'used' ? 'codes.usedHelp' : 'codes.again')}</p>
      </div>
    )
  }
  return (
    <>
      <p>{t('codes.instructions')}</p>
      <div className="codes-summary">
        <strong>{t('codes.label')}</strong>
        <span role="timer">
          <Clock3 size={15} />
          {t('codes.remaining', { time: remaining(left) })}
        </span>
      </div>
      <code className="codes-command" aria-label={t('codes.label')} dir="ltr">
        {command.installCommand}
      </code>
      <div className="codes-actions">
        <button type="button" className="btn primary" onClick={() => void copyCommand()}>
          {copy === 'done' ? <Check size={16} /> : <Copy size={16} />}
          {t(copy === 'done' ? 'common.copied' : 'codes.copy')}
        </button>
        <Revoke id={command.id} onFinish={setFinished} />
      </div>
      {copy === 'manual' && (
        <p className="codes-manual" role="alert">
          {t('codes.manual')}
        </p>
      )}
      <div className="hint">
        <ShieldAlert size={18} />
        {t('codes.private')}
      </div>
      {list.error && <Feedback error={list.error} onRetry={() => void list.refetch()} />}
    </>
  )
}

// 一次打开仅发一次 POST，严格模式下重复挂载 effect 时也共用原请求。
// 含接入码的命令只存在于当前对话框，不能进入查询或写操作的缓存。
export function AddMachineDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const request = useRef<Promise<Command> | null>(null)
  const [command, setCommand] = useState<Command>()
  const [error, setError] = useState<unknown>()
  useEffect(() => {
    request.current ??= api
      .request<CreatedEnrollCode>('POST', path)
      .then(({ id, expiresAt, installCommand }) => ({ id, expiresAt, installCommand }))
      .finally(() => {
        void client.invalidateQueries({ queryKey })
      })
    let active = true
    void request.current.then(
      (result) => {
        if (active) setCommand(result)
      },
      (cause) => {
        if (active) setError(cause)
      },
    )
    return () => {
      active = false
    }
  }, [client])
  return (
    <Dialog title={t('codes.add')} onClose={onClose}>
      {command ? (
        <Install command={command} />
      ) : error ? (
        <>
          <Feedback error={error} />
          <div className="hint">{t('codes.check')}</div>
        </>
      ) : (
        <Loading />
      )}
      <footer>
        <button type="button" className="btn" onClick={onClose}>
          {t('codes.done')}
        </button>
      </footer>
    </Dialog>
  )
}

function CodeList() {
  const { t, i18n } = useTranslation()
  const list = useCodes()
  const rows = list.data?.items ?? []
  const until = rows.reduce(
    (latest, row) =>
      row.status === 'unused' ? Math.max(latest, Date.parse(row.expiresAt)) : latest,
    0,
  )
  const now = useClock(until)
  const latestExpired = rows.reduce((latest, row) => {
    const expiry = Date.parse(row.expiresAt)
    return row.status === 'unused' && expiry <= now ? Math.max(latest, expiry) : latest
  }, 0)
  useFinalCheck(latestExpired)
  return (
    <>
      <p className="muted">{t('codes.hint')}</p>
      {list.isPending && <Loading />}
      {list.error && <Feedback error={list.error} onRetry={() => void list.refetch()} />}
      {list.data && !rows.length && <p>{t('codes.empty')}</p>}
      <ul>
        {rows.map((row) => {
          const left = seconds(row.expiresAt, now)
          const status = row.status === 'unused' && !left ? 'expired' : row.status
          return (
            <li key={row.id}>
              <div>
                <time dateTime={row.createdAt}>
                  {new Date(row.createdAt).toLocaleString(i18n.language)}
                </time>
                <div className="muted">
                  <span>{t(`codes.status.${status}`)}</span>
                  {status === 'unused' && (
                    <span>{t('codes.remaining', { time: remaining(left) })}</span>
                  )}
                </div>
              </div>
              {status === 'unused' && <Revoke id={row.id} />}
            </li>
          )
        })}
      </ul>
    </>
  )
}

export function EnrollCodes() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <section className="panel codes-panel">
      <button
        type="button"
        className="codes-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <KeyRound size={18} />
        {t('codes.manage')}
        <ChevronDown size={18} />
      </button>
      {open && <CodeList />}
    </section>
  )
}
