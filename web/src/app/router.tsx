import { ProjectDetail } from '../pages/ProjectDetail.js'
import { Machines } from '../pages/Machines.js'
import { MachineDetail } from '../pages/MachineDetail.js'
import { Link, Navigate, Route, Routes } from 'react-router'
import { useTranslation } from 'react-i18next'

export function AppRoutes() {
  const { t } = useTranslation()
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/machines" replace />} />
      <Route path="/machines" element={<Machines />} />
      <Route path="/machines/:machineId" element={<MachineDetail />} />
      <Route path="/projects/:projectId" element={<ProjectDetail />} />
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
