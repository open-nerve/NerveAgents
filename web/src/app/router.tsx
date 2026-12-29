import { Link, Navigate, Route, Routes } from 'react-router'
import { useTranslation } from 'react-i18next'

export function AppRoutes() {
  const { t } = useTranslation()
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/machines" replace />} />
      <Route path="/machines" element={<h1>{t('nav.machines')}</h1>} />
      <Route
        path="*"
        element={
          <section className="empty">
            <h1>{t('nav.notFound')}</h1>
            <Link className="btn" to="/machines">
              {t('nav.home')}
            </Link>
          </section>
        }
      />
    </Routes>
  )
}
