import { memo, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  ShieldQuestion,
  ShieldCheck,
  ShieldAlert,
  ShieldX,
  Shield,
  TriangleAlert,
} from 'lucide-react'
import type { ApprovalBody, ApprovalOption, FileDiff } from '@nerveagents/protocol'
import { TimelineText, visibleText, previewLength } from './TimelineText.js'
import { answeredOption, approvalChoice } from './approvalChoice.js'
import './ApprovalCard.css'

const groupSize = 12

function FileText({ text, excerpt }: { text: string; excerpt: boolean }) {
  const { t } = useTranslation()
  if (text === '')
    return (
      <div className="approval-file-note">
        {t(excerpt ? 'approval.emptyPart' : 'approval.empty')}
      </div>
    )
  return (
    <>
      {!text.trim() && <div className="approval-file-note">{t('approval.blank')}</div>}
      <TimelineText approval file text={text} />
    </>
  )
}

function Change({ file }: { file: FileDiff }) {
  const { t } = useTranslation()
  const type = file.deleted ? 'remove' : file.oldText === null ? 'new' : 'modify'
  // 修改只包含一段差异，空片段不能推断成整个文件为空。
  const excerpt = type === 'modify'
  return (
    <section className="approval-change">
      <header>
        <strong className={'approval-' + type}>{t(`approval.${type}`)}</strong>
        <TimelineText approval text={file.path} />
      </header>
      {file.oldText !== null && (
        <div className="approval-old">
          <strong>{t(excerpt ? 'approval.beforePart' : 'approval.before')}</strong>
          <FileText text={file.oldText} excerpt={excerpt} />
        </div>
      )}
      {(!file.deleted || file.newText) && (
        <div className="approval-new">
          <strong>{t(excerpt ? 'approval.afterPart' : 'approval.after')}</strong>
          <FileText text={file.newText} excerpt={excerpt} />
        </div>
      )}
    </section>
  )
}

function Files({ files }: { files: FileDiff[] }) {
  const { t } = useTranslation()
  const [start, setStart] = useState(0)
  const limit = start + groupSize
  return (
    <>
      {files.length > groupSize && (
        <div className="approval-pages">
          <span aria-live="polite">
            {t('approval.range', {
              start: start + 1,
              end: Math.min(files.length, limit),
              total: files.length,
            })}
          </span>
          <button
            data-layout
            className="btn"
            type="button"
            disabled={!start}
            onClick={() => setStart(start - groupSize)}
          >
            {t('approval.previous')}
          </button>
          <button
            data-layout
            className="btn"
            type="button"
            disabled={limit >= files.length}
            onClick={() => setStart(limit)}
          >
            {t('approval.next')}
          </button>
        </div>
      )}
      {files.slice(start, limit).map((file, index) => (
        <Change key={start + index} file={file} />
      ))}
    </>
  )
}

// 多个路径、说明分行编号。先转义每一项，内容中的换行不能冒充下一项。
function lines(items: string[]) {
  return items.map((text, index) => index + 1 + '. ' + visibleText(text)).join('\n')
}

interface DetailsProps {
  body: ApprovalBody
  notes: string
  paths: string
}

const Details = memo(function Details({ body, notes, paths }: DetailsProps) {
  const { t } = useTranslation()
  const { command, cwd, diffs = [], otherInput } = body.detail
  return (
    <div className="approval-detail">
      {body.title && (
        <div className="approval-title">
          <TimelineText approval text={body.title} />
        </div>
      )}
      {command !== undefined && (
        <section>
          <h4>{t('approval.command')}</h4>
          <div className="approval-command">
            <TimelineText approval text={command} />
          </div>
        </section>
      )}
      {cwd && (
        <section>
          <h4>{t('approval.cwd')}</h4>
          <TimelineText approval text={cwd} />
        </section>
      )}
      {notes.length > 0 && (
        <section className="approval-extra">
          <h4>{t('approval.notes')}</h4>
          <TimelineText text={notes} />
        </section>
      )}
      {otherInput && (
        <section className="approval-extra">
          <h4>{t('approval.input')}</h4>
          <TimelineText approval text={otherInput} />
        </section>
      )}
      {paths.length > 0 && (
        <section className="approval-extra">
          <h4>{t('approval.paths')}</h4>
          <TimelineText text={paths} />
        </section>
      )}
      {diffs.length > 0 && <Files files={diffs} />}
    </div>
  )
})

// 按钮写明协议规定的实际授权范围。保留 agent 给的补充说明，但不能让它替按钮命名。
function Option({
  option,
  disabled,
  description,
  choose,
}: {
  option: ApprovalOption
  disabled: boolean
  description: string | undefined
  choose?: () => void
}) {
  const { t } = useTranslation()
  const id = useId()
  const text = t(`approval.${approvalChoice(option)}`)
  const label = option.label && option.label !== text ? visibleText(option.label) : undefined
  const describedBy = [description, label ? id : undefined].filter(Boolean).join(' ') || undefined
  return (
    <div className="approval-option">
      {choose ? (
        <button
          type="button"
          disabled={disabled}
          className={'btn approve-' + option.kind}
          aria-describedby={describedBy}
          onClick={choose}
        >
          {text}
        </button>
      ) : (
        <strong>{text}</strong>
      )}
      {label && (
        <small id={id} dir="auto">
          {label}
        </small>
      )}
    </div>
  )
}

function useWarnings({ body, notes, paths }: DetailsProps, duplicate: boolean) {
  const { t } = useTranslation()
  const { command, cwd, diffs = [], otherInput, truncated } = body.detail
  const missing =
    !command?.trim() &&
    !diffs.length &&
    !paths.length &&
    !body.detail.notes?.some((note) => note.trim()) &&
    !otherInput?.trim()
  const none = body.state.status === 'pending' && !body.options.length
  const long =
    [body.title, command, cwd, otherInput].some((value) => value && value.length > previewLength) ||
    diffs.length > groupSize ||
    diffs.some((diff) =>
      [diff.path, diff.oldText, diff.newText].some(
        (value) => value && value.length > previewLength,
      ),
    ) ||
    notes.length > previewLength ||
    paths.length > previewLength
  return [
    duplicate && t('approval.duplicateOptions'),
    missing && t('approval.noDetail'),
    diffs.some((file) => !file.deleted && file.oldText === '' && file.newText === '') &&
      t('approval.unspecified'),
    truncated && t('approval.incomplete'),
    long && t('approval.review'),
    none && t('approval.noOptions'),
  ].filter(Boolean)
}

interface CardProps {
  body: ApprovalBody
  disabled: boolean
  waiting: boolean
  onAnswer: (approvalId: string, optionId: string) => void
}

export const ApprovalCard = memo(function ApprovalCard({
  body,
  disabled,
  waiting,
  onAnswer,
}: CardProps) {
  const { t } = useTranslation()
  const { approvalId, state, options } = body
  const details = useMemo(
    () => ({ body, notes: lines(body.detail.notes ?? []), paths: lines(body.detail.paths ?? []) }),
    [body],
  )
  const pending = state.status === 'pending'
  const duplicate =
    pending && new Set(options.map((option) => option.optionId)).size !== options.length
  const warnings = useWarnings(details, duplicate)
  const chosen = answeredOption(body)
  const refused = chosen?.kind.startsWith('reject_')
  const Icon = pending
    ? ShieldQuestion
    : state.status === 'expired'
      ? ShieldAlert
      : refused
        ? ShieldX
        : chosen?.kind.startsWith('allow_')
          ? ShieldCheck
          : Shield
  const id = useId()
  return (
    <article className={'approval-card ' + state.status}>
      <header>
        <Icon size={21} />
        <h3>{refused ? t('approval.refused') : t(`approval.${state.status}`)}</h3>
        <code dir="ltr">{visibleText(body.toolKind)}</code>
      </header>
      <Details {...details} />
      <footer>
        {warnings.length > 0 && (
          <div className="approval-warning" id={id} role={duplicate ? 'alert' : undefined}>
            <TriangleAlert size={18} />
            <div>
              {warnings.map((message, i) => (
                <p key={i}>{message}</p>
              ))}
            </div>
          </div>
        )}
        {pending && !duplicate && (
          <div className="approval-options">
            {options.map((option, index) => (
              <Option
                key={index}
                option={option}
                disabled={disabled || waiting}
                description={warnings.length ? id : undefined}
                choose={() => onAnswer(approvalId, option.optionId)}
              />
            ))}
          </div>
        )}
        {pending && !duplicate && waiting && <div role="status">{t('approval.waiting')}</div>}
        {chosen && <Option option={chosen} disabled description={undefined} />}
      </footer>
    </article>
  )
})
