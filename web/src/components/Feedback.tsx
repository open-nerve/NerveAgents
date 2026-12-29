import { AlertCircle, LoaderCircle, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../api/client.js'
import { errorText } from '../api/errors.js'

export function Loading() {
  const { t } = useTranslation()
  return (
    <div className="loading" role="status">
      <LoaderCircle size={18} className="spin" />
      {t('common.loading')}
    </div>
  )
}

export function Feedback({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useTranslation()
  const problem = error instanceof ApiError ? error : undefined
  const text =
    problem?.status === 0 && problem.code === 'internal'
      ? {
          what: t('common.network'),
          impact: t('common.networkImpact'),
          action: t('common.networkAction'),
        }
      : errorText(problem?.code ?? 'internal', t)
  return (
    <div className="feedback" role="alert">
      <AlertCircle size={18} aria-hidden="true" />
      <div>
        <strong>{text.what}</strong>
        <p>
          {text.impact} {text.action}
        </p>
        {!!problem?.retryAfter && <p>{t('common.wait', { seconds: problem.retryAfter })}</p>}
        {onRetry && (
          <button className="btn" onClick={onRetry} type="button">
            <RefreshCw size={15} />
            {t('common.retry')}
          </button>
        )}
      </div>
    </div>
  )
}
