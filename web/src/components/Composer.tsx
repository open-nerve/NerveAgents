import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUp, Square, X } from 'lucide-react'
import type { Session, SessionOptions } from '@nerveagents/protocol'
import { ApiError } from '../api/client.js'
import type { useActions } from '../session/useActions.js'
import { OptionsBar } from './OptionsBar.js'
import { TimelineText, visibleText } from './TimelineText.js'
import { Feedback } from './Feedback.js'

type Controls = ReturnType<typeof useActions>
export function OperationFeedback({
  actions,
  enabled,
  invalid,
  running,
}: {
  actions: Controls
  enabled: boolean
  invalid: boolean
  running: boolean
}) {
  const { t } = useTranslation()
  return (
    <>
      {actions.error && (
        <div className="operation-error">
          <button aria-label={t('chat.dismiss')} className="icon-button" onClick={actions.dismiss}>
            <X size={16} />
          </button>
          <Feedback error={actions.error} />
          {actions.error.option && (
            <p>{t('chat.optionFail', { option: t(`create.${actions.error.option}`) })}</p>
          )}
        </div>
      )}
      {actions.failures.map((failure) => (
        <div key={typeof failure.id + '-' + failure.id} className="operation-error">
          {failure.dismiss && (
            <button
              type="button"
              aria-label={t('chat.dismiss')}
              className="icon-button"
              onClick={failure.dismiss}
            >
              <X size={16} />
            </button>
          )}
          <strong>{t(`chat.${failure.action}`)}</strong>
          <Feedback
            error={
              new ApiError(
                failure.status === 'unknown' ? 'command_result_unknown' : 'command_undelivered',
              )
            }
          />
          {failure.text && (
            <div className="retry-preview">
              <TimelineText text={failure.text} />
            </div>
          )}
          {failure.approval && (
            <button
              type="button"
              className="btn review-answer"
              onClick={() => {
                const row = document.querySelector<HTMLElement>(
                  `[data-record-id="${failure.approval?.id}"]`,
                )
                row?.focus({ preventScroll: true })
                row?.scrollIntoView?.({ block: 'start' })
              }}
            >
              {t('chat.review', {
                number: failure.approval.id,
                title: visibleText(failure.approval.title.slice(0, 100)),
              })}
            </button>
          )}
          {failure.retry && (
            <button
              type="button"
              className="btn"
              disabled={
                !enabled ||
                actions.sending ||
                actions.changing !== undefined ||
                (failure.action === 'prompt' ? running || invalid : !running)
              }
              onClick={failure.retry}
            >
              {t('chat.again')}
            </button>
          )}
        </div>
      ))}
    </>
  )
}

export function Composer({
  epoch,
  pauseSend = false,
  session,
  actions,
  options,
  online,
  canSend,
  invalid,
}: {
  session: Session
  epoch?: string | undefined
  pauseSend?: boolean
  actions: Controls
  options: SessionOptions | undefined
  online: boolean
  canSend: boolean
  invalid: boolean
}) {
  const { t } = useTranslation()
  const { draft, changing, sending, cancelling } = actions
  const running = !!session.currentTurn
  const large = useMemo(
    () =>
      new TextEncoder().encode(
        JSON.stringify({
          ...(epoch && { view: 2, epoch }),
          text: draft,
          expectedOptions: session.chosenOptions,
        }),
      ).length > 1048576,
    [draft, session.chosenOptions, epoch],
  )
  const blocked = pauseSend || !canSend || sending || !draft.trim() || large || running || invalid
  return (
    <div className="composer">
      {options && (
        <OptionsBar
          options={options}
          chosenOptions={session.chosenOptions}
          disabled={(!canSend && !running) || !online || !!changing || sending}
          onChange={actions.choose}
        />
      )}
      {changing && (
        <span className="muted" role="status">
          {t('chat.change', { option: t(`create.${changing}`) })}
        </span>
      )}
      {invalid && (
        <p role="alert" className="field-error">
          {t('chat.checkChoices')}
        </p>
      )}
      <div className="edit-line">
        <textarea
          rows={2}
          disabled={!canSend || sending}
          aria-label={t('chat.message')}
          autoComplete="off"
          value={draft}
          placeholder={t('chat.placeholder')}
          onChange={(e) => actions.setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229 &&
              !running
            ) {
              e.preventDefault()
              if (!blocked && !e.repeat) actions.send()
            }
          }}
        />
        {running ? (
          <button
            className="btn stop-turn"
            disabled={!online || cancelling}
            onClick={actions.cancel}
          >
            <Square size={15} fill="currentColor" />
            {t(cancelling ? 'chat.stopping' : 'chat.stop')}
          </button>
        ) : (
          <button className="btn primary" disabled={blocked} onClick={actions.send}>
            <ArrowUp size={18} />
            {t(sending ? 'chat.sending' : 'chat.send')}
          </button>
        )}
      </div>
      {large ? (
        <p role="alert" className="field-error">
          {t('chat.tooLarge')}
        </p>
      ) : (
        canSend &&
        !sending &&
        !invalid && (
          <div className={running ? 'send-hint draft-hint' : 'send-hint'}>
            {t(running ? 'chat.draftHint' : 'chat.hint')}
          </div>
        )
      )}
    </div>
  )
}
