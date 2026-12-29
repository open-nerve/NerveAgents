import { useState, type SubmitEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowRight, Eye, EyeOff, LockKeyhole } from 'lucide-react'
import type { Me } from '@nerveagents/protocol'
import { api } from '../api/client.js'
import { Brand } from '../components/Brand.js'
import { Feedback } from '../components/Feedback.js'
import { Language } from '../components/Language.js'
import { Network } from '../components/Network.js'

export function Login({ onLogin }: { onLogin: (me: Me) => void }) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const password = new FormData(form).get('password')
    if (!password) return
    setBusy(true)
    setError(undefined)
    try {
      const me = await api.request<Me>('POST', '/login', { password })
      form.reset()
      onLogin(me)
    } catch (cause) {
      setError(cause)
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="login">
      <section className="login-art">
        <Brand />
        <div className="login-lead">
          <p>
            {t('login.line1')}
            <br />
            {t('login.line2')}
          </p>
          <span>{t('login.caption')}</span>
        </div>
        <Network />
      </section>
      <div className="login-main">
        <header>
          <Brand />
          <Language />
        </header>
        <form onSubmit={(e) => void submit(e)}>
          <div className="eyebrow">
            <span className="dot online" />
            {t('login.eyebrow')}
          </div>
          <h1>{t('login.title')}</h1>
          <p className="muted">{t('login.subheading')}</p>
          <label htmlFor="login-password">{t('login.password')}</label>
          <div className="password">
            <LockKeyhole size={18} aria-hidden="true" />
            <input
              id="login-password"
              name="password"
              type={visible ? 'text' : 'password'}
              autoComplete="current-password"
              required
              readOnly={busy}
              placeholder={t('login.placeholder')}
            />
            <button
              type="button"
              className="icon-button"
              aria-label={t(visible ? 'login.hide' : 'login.show')}
              onClick={() => setVisible(!visible)}
            >
              {visible ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
          {error !== undefined && <Feedback error={error} />}
          <button type="submit" className="btn primary" disabled={busy}>
            {t(busy ? 'login.busy' : 'login.title')}
            <ArrowRight size={18} />
          </button>
        </form>
      </div>
    </main>
  )
}
