import { useTranslation } from 'react-i18next'

export function Brand() {
  const { t } = useTranslation()
  return (
    <span className="brand">
      <svg width="33" height="33" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <rect width="36" height="36" rx="10" fill="var(--brand-mark, #08796C)" />
        <path
          d="M10 26V10L26 26V10"
          stroke="white"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2.8"
        />
        <circle cx="10" cy="26" r="3.2" fill="#8EFFE1" />
        <circle cx="26" cy="10" r="3.2" fill="#8EFFE1" />
      </svg>
      {t('brand')}
    </span>
  )
}
