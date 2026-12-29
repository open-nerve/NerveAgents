import { Settings } from '../pages/Settings.js'
import { lazy, Suspense } from 'react'
import { Loading, Feedback } from '../components/Feedback.js'
import { ApiError } from '../api/client.js'
import { ProjectDetail } from '../pages/ProjectDetail.js'
import { Machines } from '../pages/Machines.js'
import { MachineDetail } from '../pages/MachineDetail.js'
import { Link, Navigate, Route, Routes } from 'react-router'
import { useTranslation } from 'react-i18next'

// 会话页包含 Markdown 解析器。中心升级后旧资源可能已被替换，重试时读取新版首页。
const Session = lazy(async () => {
  try {
    const page = await import('../pages/Session.js')
    return { default: page.Session }
  } catch {
    return {
      default: () => (
        <Feedback error={new ApiError('internal')} onRetry={() => location.reload()} />
      ),
    }
  }
})

export function AppRoutes() {
  const { t } = useTranslation()
  return (
    <Routes>
      <Route path="/settings" element={<Settings />} />
      <Route
        path="/sessions/:sessionId"
        element={
          <Suspense fallback={<Loading />}>
            <Session />
          </Suspense>
        }
      />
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
