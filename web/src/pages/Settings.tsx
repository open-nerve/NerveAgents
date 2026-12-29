import { useState, type SubmitEvent } from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeft,
  AlertCircle,
  CheckCircle,
  LockKeyhole,
  LogOut,
  PanelsTopLeft,
} from 'lucide-react'
import { useAccount } from '../app/live.js'
import { useChanges } from '../app/accountChanges.js'
import { Feedback } from '../components/Feedback.js'
import './settings.css'

function Password() {
  const { t } = useTranslation()
  const { result, change, reset } = useChanges()
  const busy = result.type === 'password' || result.type === 'logout'
  const [mismatch, setMismatch] = useState(false)
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const values = new FormData(form)
    const currentPassword = values.get('currentPassword')
    const newPassword = values.get('newPassword')
    if (
      typeof currentPassword !== 'string' ||
      typeof newPassword !== 'string' ||
      !currentPassword ||
      !newPassword
    )
      return
    if (newPassword !== values.get('confirmPassword')) {
      setMismatch(true)
      return
    }
    setMismatch(false)
    form.reset()
    change({ currentPassword, newPassword })
  }
  return (
    <section className="panel settings-panel">
      <h2>
        <LockKeyhole size={19} />
        {t('settings.password')}
      </h2>
      <p className="muted">{t('settings.scope')}</p>
      <form
        method="post"
        onSubmit={submit}
        onChange={() => {
          setMismatch(false)
          if (result.type === 'changed' || result.type === 'passwordError') reset()
        }}
      >
        <label>
          {t('settings.current')}
          <input
            type="password"
            name="currentPassword"
            autoComplete="current-password"
            required
            disabled={busy}
          />
        </label>
        <label>
          {t('settings.new')}
          <input
            type="password"
            name="newPassword"
            autoComplete="new-password"
            aria-describedby="password-rules"
            required
            disabled={busy}
          />
        </label>
        <p className="muted" id="password-rules">
          {t('settings.rules')}
        </p>
        <label>
          {t('settings.confirm')}
          <input
            type="password"
            name="confirmPassword"
            autoComplete="new-password"
            aria-invalid={mismatch}
            required
            disabled={busy}
          />
        </label>
        {mismatch && (
          <div className="feedback" role="alert">
            <AlertCircle size={17} />
            {t('settings.mismatch')}
          </div>
        )}
        {result.type === 'passwordError' && <Feedback error={result.error} />}
        {result.type === 'verify' && (
          <div className="caution" role="alert">
            <AlertCircle size={17} />
            {t('settings.verify')}
          </div>
        )}
        {result.type === 'changed' && (
          <div className="hint" role="status">
            <CheckCircle size={17} />
            {t('settings.changed')}
          </div>
        )}
        <button className="btn primary" type="submit" disabled={busy}>
          {t(result.type === 'password' ? 'common.saving' : 'settings.password')}
        </button>
      </form>
    </section>
  )
}

function Browser() {
  const { t, i18n } = useTranslation()
  const { me } = useAccount()
  const { result, logout } = useChanges()
  const busy = result.type === 'password' || result.type === 'logout'
  return (
    <div className="settings-column">
      <section className="panel settings-panel">
        <h2>
          <PanelsTopLeft size={19} />
          {t('settings.browser')}
        </h2>
        <label>
          {t('settings.language')}
          <select
            value={i18n.language}
            onChange={(event) => void i18n.changeLanguage(event.target.value)}
          >
            <option value="zh" lang="zh">
              {t('settings.zh')}
            </option>
            <option value="en" lang="en">
              {t('settings.en')}
            </option>
          </select>
        </label>
        <div className="settings-logout">
          <button type="button" className="btn destructive" disabled={busy} onClick={logout}>
            <LogOut size={17} />
            {t(result.type === 'logout' ? 'settings.leaving' : 'settings.logout')}
          </button>
          {result.type === 'logoutError' && <Feedback error={result.error} />}
          {result.type === 'logoutUnknown' && (
            <div className="feedback" role="alert">
              <AlertCircle size={17} />
              {t('settings.logoutUnknown')}
            </div>
          )}
        </div>
      </section>
      <section className="panel settings-panel">
        <h2>{t('settings.versions')}</h2>
        <dl>
          <div>
            <dt>{t('settings.center')}</dt>
            <dd>{me.serverVersion}</dd>
          </div>
          <div>
            <dt>{t('settings.edge')}</dt>
            <dd>{me.edgeVersion}</dd>
          </div>
        </dl>
      </section>
    </div>
  )
}

export function Settings() {
  const { t } = useTranslation()
  return (
    <>
      <Link className="back" to="/machines">
        <ArrowLeft size={17} />
        {t('machines.all')}
      </Link>
      <header className="page-heading">
        <h1>{t('nav.settings')}</h1>
      </header>
      <div className="settings-layout">
        <Password />
        <Browser />
      </div>
    </>
  )
}
