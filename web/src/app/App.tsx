import type { i18n } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { BrowserRouter } from 'react-router'
import { basePath } from '../api/base.js'
import { AuthGuard } from './AuthGuard.js'

export function App({ i18n }: { i18n: i18n }) {
  return (
    <I18nextProvider i18n={i18n}>
      <BrowserRouter basename={basePath()}>
        <AuthGuard />
      </BrowserRouter>
    </I18nextProvider>
  )
}
