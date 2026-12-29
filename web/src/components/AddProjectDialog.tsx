import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient } from '@tanstack/react-query'
import type { Machine } from '@nerveagents/protocol'
import { ApiError } from '../api/client.js'
import { addProject, refreshProjects } from '../api/projects.js'
import { Dialog } from './Dialog.js'
import { Feedback } from './Feedback.js'

export function AddProjectDialog({
  machine,
  reason,
  onClose,
}: {
  machine: Machine
  reason: string | undefined
  onClose: () => void
}) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>()
  const hint = useId()
  const invalid = path.includes('\0') || new TextEncoder().encode(path).length > 4096
  const uncertain = error instanceof ApiError && error.code === 'command_result_unknown'
  const blocked = uncertain || !!reason || invalid || !path || busy

  const submit = async () => {
    if (blocked) return
    setBusy(true)
    setError(undefined)
    try {
      // 空格、~、链接后的 .. 都可以改变实际目录，由机器按原文检查。
      await addProject(machine.id, path)
      onClose()
    } catch (cause) {
      setError(cause)
      setBusy(false)
    } finally {
      // 重复目录或应答丢失时，项目可能已经存在。
      refreshProjects(client)
    }
  }

  return (
    <Dialog title={t('projects.add')} onClose={onClose} busy={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <p className="muted" id={hint}>
          {t('projects.hint', { name: machine.name })}
        </p>
        <label>
          {t('projects.path')}
          <textarea
            rows={2}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }}
            name="path"
            required
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            value={path}
            placeholder={t('projects.placeholder')}
            aria-describedby={hint}
            aria-invalid={invalid}
            disabled={busy || uncertain}
            onChange={(e) => {
              setPath(e.target.value)
              setError(undefined)
            }}
          />
        </label>
        {invalid && (
          <p role="alert" className="field-error">
            {t('projects.invalidPath')}
          </p>
        )}
        {error !== undefined && <Feedback error={error} />}
        {uncertain && <p className="hint">{t('projects.verify')}</p>}
        {reason && (
          <p className="hint" role="status">
            {reason}
          </p>
        )}
        <footer>
          <button className="btn" type="button" onClick={onClose} disabled={busy}>
            {t(uncertain ? 'projects.viewList' : 'common.cancel')}
          </button>
          <button className="btn primary" type="submit" disabled={blocked}>
            {busy ? t('projects.checking') : t('projects.add')}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}
