import { createInstance, type i18n } from 'i18next'
import { preference, remember } from '../app/preferences.js'
import { resources } from './resources.js'

export type Lang = 'zh' | 'en'

export function preferredLanguage(): Lang {
  const saved = preference('language')
  if (saved === 'zh' || saved === 'en') return saved
  return navigator.language.startsWith('zh') ? 'zh' : 'en'
}

/** 每次返回一个独立的实例，不改 i18next 的全局实例。 */
export async function createI18n(lng: Lang): Promise<i18n> {
  const instance = createInstance()
  await instance.init({
    lng,
    resources,
    // React 渲染时已经转义
    interpolation: { escapeValue: false },
  })
  document.documentElement.lang = lng
  instance.on('languageChanged', (language) => {
    document.documentElement.lang = language
    remember('language', language)
  })
  return instance
}
