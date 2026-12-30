import type { ChosenOptions, OptionId, SessionOptions } from '@nerveagents/protocol'
import { useTranslation } from 'react-i18next'
import './OptionsBar.css'

const fields = ['model', 'effort', 'mode'] as const

export function selected(options: SessionOptions, chosenOptions: ChosenOptions): ChosenOptions {
  const result: ChosenOptions = {}
  for (const id of fields) {
    const group = options[id]
    if (group) result[id] = chosenOptions[id] ?? group.current
  }
  return result
}

export function available(options: SessionOptions, chosenOptions: ChosenOptions) {
  return unavailable(options, chosenOptions) === undefined
}

export function unavailable(options: SessionOptions, chosenOptions: ChosenOptions) {
  return fields.find((id) => {
    const group = options[id]
    return (
      group &&
      !group.choices.some((choice) => choice.value === (chosenOptions[id] ?? group.current))
    )
  })
}

export function OptionsBar({
  options,
  chosenOptions,
  onChange,
  disabled = false,
}: {
  options: SessionOptions
  chosenOptions: ChosenOptions
  disabled?: boolean
  onChange: (option: OptionId, value: string) => void
}) {
  const { t } = useTranslation()
  return (
    <div className="options-bar">
      {fields.map((id) => {
        const group = options[id]
        if (!group) return null
        const value = chosenOptions[id] ?? group.current
        const current = group.choices.find((choice) => choice.value === value)
        return (
          <div key={id} className="option-field">
            <label>
              {t(`create.${id}`)}
              <select
                disabled={disabled}
                value={value}
                onChange={(event) => onChange(id, event.target.value)}
              >
                {!current && (
                  <option disabled value={value}>
                    {t('create.unavailable', { value })}
                  </option>
                )}
                {group.choices.map((choice) => (
                  <option key={choice.value} value={choice.value} title={choice.description}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            {current?.description && <small className="muted">{current.description}</small>}
          </div>
        )
      })}
    </div>
  )
}
