import { useState, type ReactNode } from 'react'
import { Pencil, Trash2, TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Dialog } from './Dialog.js'
import { Feedback } from './Feedback.js'

export function ResourceActions({
  name,
  label,
  title,
  confirm,
  impact,
  rename,
  remove,
  deleteLabel,
  onDialogChange,
  compact = false,
  paused = false,
}: {
  name: string
  label: string
  title: string
  confirm: string
  impact: ReactNode
  rename: (name: string) => Promise<void>
  remove: () => Promise<void>
  deleteLabel?: string
  onDialogChange?: (open: boolean) => void
  compact?: boolean
  paused?: boolean
}) {
  const { t } = useTranslation()
  const [dialog, setDialog] = useState<'rename' | 'remove' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const [proposed, setProposed] = useState(name)
  const value = proposed.trim()
  const invalid = !value || [...value].length > 200 || /\p{Cc}/u.test(value)
  const close = () => {
    setDialog(null)
    onDialogChange?.(false)
    setError(undefined)
  }
  const submit = async () => {
    if (paused || busy || (dialog === 'rename' && invalid)) return
    setBusy(true)
    setError(undefined)
    try {
      if (dialog === 'rename') await rename(value)
      else await remove()
      close()
    } catch (cause) {
      setError(cause)
    } finally {
      setBusy(false)
    }
  }
  const drop = deleteLabel ?? t('common.remove')
  return (
    <div className="actions">
      <button
        className={compact ? 'icon-button' : 'btn'}
        title={t('common.rename')}
        disabled={paused}
        aria-label={compact ? t('common.rename') + ' ' + name : undefined}
        onClick={() => {
          setProposed(name)
          onDialogChange?.(true)
          setDialog('rename')
        }}
      >
        <Pencil size={16} />
        {!compact && t('common.rename')}
      </button>
      <button
        className={compact ? 'icon-button destructive' : 'btn destructive'}
        title={drop}
        disabled={paused}
        aria-label={compact ? drop + ' ' + name : undefined}
        onClick={() => {
          onDialogChange?.(true)
          setDialog('remove')
        }}
      >
        <Trash2 size={16} />
        {!compact && drop}
      </button>
      {dialog && (
        <Dialog title={dialog === 'rename' ? title : confirm} onClose={close} busy={busy}>
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            {dialog === 'rename' ? (
              <label>
                {label}
                <input
                  name="name"
                  required
                  value={proposed}
                  onChange={(e) => setProposed(e.target.value)}
                  disabled={busy}
                  aria-invalid={!!invalid}
                />
                {invalid && <span className="field-error">{t('common.nameHint')}</span>}
              </label>
            ) : (
              <div className="caution">
                <TriangleAlert size={20} />
                <div>{impact}</div>
              </div>
            )}
            {error !== undefined && <Feedback error={error} />}
            {paused && <p role="status">{t('common.networkImpact')}</p>}
            <footer>
              <button type="button" className="btn" onClick={close} disabled={busy}>
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                className={'btn ' + (dialog === 'rename' ? 'primary' : 'danger')}
                disabled={paused || busy || (dialog === 'rename' && !!invalid)}
              >
                {busy ? t('common.saving') : dialog === 'rename' ? t('common.save') : drop}
              </button>
            </footer>
          </form>
        </Dialog>
      )}
    </div>
  )
}
