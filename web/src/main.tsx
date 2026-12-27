import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { createI18n, type Lang } from './i18n/index.js'
import './index.css'

const lng: Lang = navigator.language.startsWith('zh') ? 'zh' : 'en'
const i18n = await createI18n(lng)
document.documentElement.lang = lng

const container = document.getElementById('root')
if (!container) throw new Error('index.html has no #root element')

createRoot(container).render(
  <StrictMode>
    <App i18n={i18n} />
  </StrictMode>,
)
