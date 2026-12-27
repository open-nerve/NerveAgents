import type { i18n } from 'i18next'
import { I18nextProvider, useTranslation } from 'react-i18next'

export function App({ i18n }: { i18n: i18n }) {
  return (
    <I18nextProvider i18n={i18n}>
      <LoginHeading />
    </I18nextProvider>
  )
}

function LoginHeading() {
  const { t } = useTranslation()
  return <h1 className="p-6 text-2xl font-semibold">{t('login.title')}</h1>
}
