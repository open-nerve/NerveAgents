import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, LoaderCircle, RefreshCw } from 'lucide-react'
import type { ToolDetail as Detail, ToolContentBlock } from '@nerveagents/protocol'
import type { Pane } from '../session/useToolDetail.js'
import './ToolDetail.css'

function plain(text: string) {
  return text.replace(/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu, (c) =>
    c === '\n' || c === '\t' ? c : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

// 复制和显示从同一份文本生成，不将未展示的字段或控制序列带入剪贴板。
function Content({ detail }: { detail: Detail }) {
  const { t, i18n } = useTranslation()
  const [status, set] = useState<'ready' | 'copying' | 'copied' | 'failed'>('ready')
  const groups = useMemo(() => {
    const blocks = [...detail.blocks]
    if (
      detail.source === 'runtime' &&
      blocks.every((b) => b.kind === 'command' || b.kind === 'arguments')
    )
      blocks.push({ kind: 'output', state: 'not_received' })
    const sections: { kind: ToolContentBlock['kind']; text: string[] }[] = []
    for (const block of blocks) {
      let group = sections.at(-1)
      if (group?.kind !== block.kind) {
        group = { kind: block.kind, text: [] }
        sections.push(group)
      }
      group.text.push(
        block.state === 'present'
          ? plain(block.text!)
          : block.state === 'not_received'
            ? t(`detail.waiting.${block.kind}`)
            : t(`detail.state.${block.state}`),
      )
    }
    return sections.map(({ kind, text }) => ({ kind, text: text.join('\n') }))
  }, [detail, t])
  const warnings = [
    detail.nativeCoverage !== 'complete' && t(`detail.${detail.nativeCoverage}`),
    detail.truncated && t('detail.truncated'),
  ].filter((line): line is string => !!line)
  const text = [...warnings, ...groups.map((g) => t(`detail.kind.${g.kind}`) + '\n' + g.text)].join(
    '\n\n',
  )
  async function copy() {
    if (status === 'copying') return
    set('copying')
    try {
      await navigator.clipboard.writeText(text)
      set('copied')
    } catch {
      set('failed')
    }
  }
  return (
    <>
      <div className="na-detail-meta">
        <strong>{t(`detail.${detail.source}`)}</strong>
        <time dateTime={detail.capturedAt}>
          {t('detail.captured', {
            time: new Date(detail.capturedAt).toLocaleString(i18n.language),
          })}
        </time>
        {detail.exitCode !== undefined && (
          <span>{t('detail.exit', { code: detail.exitCode })}</span>
        )}
        {detail.durationMs !== undefined && (
          <span>{t('detail.duration', { ms: detail.durationMs })}</span>
        )}
      </div>
      {warnings.map((line) => (
        <p className="na-detail-warning" key={line}>
          {line}
        </p>
      ))}
      <div className="na-detail-fields">
        {groups.map(({ kind, text }, i) => (
          <section key={i}>
            <h3>{t(`detail.kind.${kind}`)}</h3>
            {kind === 'change' && <small>{t('detail.legend')}</small>}
            <pre tabIndex={0} aria-label={t(`detail.kind.${kind}`)}>
              <code>{text}</code>
            </pre>
          </section>
        ))}
      </div>
      <button
        type="button"
        className="na-message-tool"
        aria-disabled={status === 'copying'}
        onClick={() => void copy()}
      >
        <Copy size={15} aria-hidden />
        {status === 'copied' ? <span role="status">{t('common.copied')}</span> : t('detail.copy')}
      </button>
      {status === 'failed' && (
        <>
          <p role="status">{t('detail.copyError')}</p>
          <textarea
            aria-label={t('detail.copy')}
            readOnly
            rows={5}
            value={text}
            onFocus={(e) => e.currentTarget.select()}
          />
        </>
      )}
    </>
  )
}

export function ToolDetail({
  pane,
  refresh,
  id,
  label,
}: {
  pane: Pane
  refresh?: (() => void) | undefined
  id?: string
  label?: string
}) {
  const { t } = useTranslation()
  const { reason, loading, detail, finished } = pane
  const retry =
    !finished &&
    reason &&
    ['timeout', 'busy', 'unavailable', 'cancelled', 'not_found', 'stale'].includes(reason)
  const canRefresh = !!refresh && (!reason || retry)
  const status = useRef<HTMLParagraphElement>(null)
  const statusId = useId()
  const reading = useRef(false)
  useLayoutEffect(() => {
    if (!canRefresh && reading.current && document.activeElement === document.body)
      status.current?.focus()
    reading.current = !!loading
  }, [loading, canRefresh])
  return (
    <section id={id} className="na-detail" aria-label={t('detail.title')}>
      <div className="na-detail-head">
        {label && (
          <h3 className="na-detail-title">
            <bdi>{label}</bdi>
          </h3>
        )}
        {canRefresh && (
          <button
            className="btn na-detail-refresh"
            type="button"
            aria-disabled={!!loading}
            aria-describedby={statusId}
            onClick={() => {
              if (!loading) refresh?.()
            }}
          >
            <RefreshCw size={15} aria-hidden />
            {t(retry ? 'common.retry' : finished ? 'detail.result' : 'detail.refresh')}
          </button>
        )}
      </div>
      <p
        className={loading ? 'na-detail-reading' : reason ? 'na-detail-warning' : 'na-detail-read'}
        role="status"
        id={statusId}
        aria-atomic="true"
        ref={status}
        tabIndex={-1}
      >
        {loading && <LoaderCircle size={16} className="spin" aria-hidden />}
        {loading ? t('detail.loading') : reason ? t(`detail.reason.${reason}`) : t('detail.loaded')}
      </p>
      {finished && reason !== 'finished' && (
        <p role="status">{t(detail ? 'detail.finished' : 'detail.ended')}</p>
      )}
      {!finished && detail?.source === 'runtime' && <p>{t('detail.working')}</p>}
      {detail && <Content detail={detail} />}
    </section>
  )
}
