import zhProjects from './projects.zh.json'
import zhMachines from './machines.zh.json'
import zhCodes from './codes.zh.json'
import enProjects from './projects.en.json'
import enMachines from './machines.en.json'
import enCodes from './codes.en.json'
import en from './en.json'
import zh from './zh.json'
import enErrors from './errors.en.json'
import zhErrors from './errors.zh.json'

export const resources = {
  zh: {
    translation: {
      ...zh,
      projects: zhProjects,
      machines: zhMachines,
      codes: zhCodes,
      errors: zhErrors,
    },
  },
  en: {
    translation: {
      ...en,
      projects: enProjects,
      machines: enMachines,
      codes: enCodes,
      errors: enErrors,
    },
  },
}

declare module 'i18next' {
  interface CustomTypeOptions {
    resources: typeof resources.zh
    strictKeyChecks: true
  }
}
