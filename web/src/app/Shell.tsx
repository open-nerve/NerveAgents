import { AccountChanges } from './accountChanges.js'
import { useEffect, useMemo, useState } from 'react'
import { Link, NavLink } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Settings2, ShieldCheck, WifiOff } from 'lucide-react'
import type { Me } from '@nerveagents/protocol'
import { refreshProjects } from '../api/projects.js'
import { createLiveSocket } from '../api/ws.js'
import { Brand } from '../components/Brand.js'
import { Language } from '../components/Language.js'
import { Dialog } from '../components/Dialog.js'
import { AccountContext, useConnectionStatus } from './live.js'
import { preference, remember } from './preferences.js'
import { AppRoutes } from './router.js'

function Scope() {
  const { t } = useTranslation()
  const [accepted, setAccepted] = useState(() => preference('scope') === '1')
  if (accepted) return null
  return (
    <Dialog title={t('scope.title')}>
      <p>{t('scope.text')}</p>
      <div className="hint">
        <ShieldCheck size={20} />
        {t('scope.note')}
      </div>
      <footer>
        <button
          className="btn primary"
          onClick={() => {
            remember('scope', '1')
            setAccepted(true)
          }}
        >
          {t('scope.accept')}
        </button>
      </footer>
    </Dialog>
  )
}

function Navigation() {
  const { t } = useTranslation()
  const status = useConnectionStatus()
  return (
    <>
      <a
        className="skip"
        href="#main"
        onClick={(event) => {
          event.preventDefault()
          document.getElementById('main')?.focus()
        }}
      >
        {t('nav.skip')}
      </a>
      <header className="topbar">
        <nav className="wrap">
          <Link to="/machines">
            <Brand />
          </Link>
          <span className="spacer" />
          {status !== 'reconnecting' && status !== 'mismatch' && (
            <span className="connection">
              <span className={'dot ' + status} />
              {t(`nav.${status}`)}
            </span>
          )}
          <Language />
          <NavLink to="/settings" className="subtle settings-link" aria-label={t('nav.settings')}>
            <Settings2 size={18} />
            <span>{t('nav.settings')}</span>
          </NavLink>
        </nav>
      </header>
      {(status === 'reconnecting' || status === 'mismatch') && (
        <div role="status" className="disconnected">
          <WifiOff size={16} />
          {t(`nav.${status}`)}
        </div>
      )}
    </>
  )
}

export function Shell({ me, signOut }: { me: Me; signOut: () => void }) {
  const client = useQueryClient()
  const [account, setAccount] = useState(me)
  const live = useMemo(
    () =>
      createLiveSocket({
        view: 2,
        onUnauthorized: signOut,
        onReconnected: (latest) => {
          setAccount(latest)
          void client.cancelQueries({ queryKey: ['projects'] })
          void client.invalidateQueries()
        },
      }),
    [client, signOut],
  )
  useEffect(() => live.start(), [live])
  // 有些浏览器在标签之间切换时只发 focus，不发 visibilitychange。
  useEffect(() => {
    const refresh = () => {
      refreshProjects(client)
    }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [client])
  return (
    <AccountContext.Provider value={{ me: account, signOut, live }}>
      <Navigation />
      <main className="wrap page" tabIndex={-1} id="main">
        <AccountChanges>
          <AppRoutes />
        </AccountChanges>
      </main>
      <Scope />
    </AccountContext.Provider>
  )
}
