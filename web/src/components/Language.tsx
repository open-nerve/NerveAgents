import { Languages } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export function Language() {
  const { t, i18n } = useTranslation()
  return (
    <button
      className="language subtle"
      type="button"
      aria-label={t('nav.language')}
      onClick={() => void i18n.changeLanguage(i18n.language === 'zh' ? 'en' : 'zh')}
    >
      <Languages size={17} />
      {t('nav.switch')}
    </button>
  )
}
