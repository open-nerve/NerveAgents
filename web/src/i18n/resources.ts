import en from './en.json'
import zh from './zh.json'
import enErrors from './errors.en.json'
import zhErrors from './errors.zh.json'

export const resources = {
  zh: { translation: { ...zh, errors: zhErrors } },
  en: { translation: { ...en, errors: enErrors } },
}

declare module 'i18next' {
  interface CustomTypeOptions {
    resources: typeof resources.zh
    strictKeyChecks: true
  }
}
