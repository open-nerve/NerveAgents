import { render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { App } from './App.js'

it.each([
  ['zh', '登录'],
  ['en', 'Sign in'],
] as const)('shows the login heading in %s', async (lng, text) => {
  render(<App i18n={await createI18n(lng)} />)
  expect(await screen.findByRole('heading', { name: text })).toBeInTheDocument()
})
