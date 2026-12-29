import { render, screen, fireEvent } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { OptionsBar } from './OptionsBar.js'

const options = {
  model: {
    current: 'basic',
    choices: [
      { value: 'basic', label: 'Basic' },
      { value: 'large', label: 'Large' },
    ],
  },
  effort: null,
  mode: {
    current: 'ask',
    choices: [{ value: 'ask', label: 'Ask', description: 'Ask before writing' }],
  },
}
it('uses the selection from the session, hides unavailable categories, and emits values', async () => {
  const onChange = vi.fn()
  render(
    <I18nextProvider i18n={await createI18n('zh')}>
      <OptionsBar options={options} chosenOptions={{ model: 'large' }} onChange={onChange} />
    </I18nextProvider>,
  )
  const model = screen.getByRole('combobox', { name: '模型' })
  expect(model).toHaveValue('large')
  expect(screen.queryByRole('combobox', { name: '强度' })).toBeNull()
  expect(screen.getByRole('combobox', { name: '档位' })).toHaveValue('ask')
  expect(screen.getByText('Ask before writing')).toBeVisible()
  fireEvent.change(model, { target: { value: 'basic' } })
  expect(onChange).toHaveBeenCalledWith('model', 'basic')
})
it('displays a withdrawn choice honestly instead of showing another permission', async () => {
  render(
    <I18nextProvider i18n={await createI18n('en')}>
      <OptionsBar disabled options={options} chosenOptions={{ mode: 'old' }} onChange={vi.fn()} />
    </I18nextProvider>,
  )
  const mode = screen.getByRole('combobox', { name: 'Mode' })
  expect(mode).toBeDisabled()
  expect(mode).toHaveValue('old')
  expect(screen.getByRole('option', { name: /old/ })).toBeDisabled()
  expect(screen.queryByText('Ask before writing')).toBeNull()
})
