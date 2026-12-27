import { createInstance, type i18n } from 'i18next'
import en from './en.json' with { type: 'json' }
import zh from './zh.json' with { type: 'json' }

export type Lang = 'zh' | 'en'

/** 每次返回一个独立的实例，不改 i18next 的全局实例。 */
export async function createI18n(lng: Lang): Promise<i18n> {
  const instance = createInstance()
  await instance.init({
    lng,
    resources: { zh: { translation: zh }, en: { translation: en } },
    // React 渲染时已经转义
    interpolation: { escapeValue: false },
  })
  return instance
}
