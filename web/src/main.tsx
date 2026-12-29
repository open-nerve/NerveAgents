import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { createI18n, preferredLanguage } from './i18n/index.js'
import './index.css'

const i18n = await createI18n(preferredLanguage())

const container = document.getElementById('root')
if (!container) throw new Error('index.html has no #root element')

createRoot(container).render(
  <StrictMode>
    <App i18n={i18n} />
  </StrictMode>,
)
