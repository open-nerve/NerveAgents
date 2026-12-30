import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from './Dialog.js'
import { Check, Copy } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// 只复制用户点选的正文，不从 DOM 里拼接时间、按钮文字等界面内容。
export function MessageCopy({ text, code = false }: { text: string; code?: boolean }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'waiting' | 'done' | 'failed'>()
  const label = t(code ? 'timeline.copyCode' : 'timeline.copySource')
  useEffect(() => {
    if (status !== 'done') return
    const id = window.setTimeout(() => setStatus(undefined), 2000)
    return () => window.clearTimeout(id)
  }, [status])
  async function copy() {
    setStatus('waiting')
    try {
      await navigator.clipboard.writeText(text)
      setStatus('done')
    } catch {
      setStatus('failed')
    }
  }
  return (
    <>
      <button
        type="button"
        className="na-message-tool"
        title={label}
        aria-label={label}
        disabled={status === 'waiting'}
        onClick={() => void copy()}
      >
        {status === 'done' ? <Check size={15} /> : <Copy size={15} />}
        {code && status !== 'done' && label}
        {status === 'done' && <span role="status">{t('timeline.copied')}</span>}
      </button>
      {status === 'failed' &&
        createPortal(
          <Dialog title={label} onClose={() => setStatus(undefined)}>
            <p>{t('timeline.copyFailed')}</p>
            <textarea
              aria-label={label}
              rows={7}
              readOnly
              value={text}
              onFocus={(event) => event.currentTarget.select()}
            />
          </Dialog>,
          document.body,
        )}
    </>
  )
}
