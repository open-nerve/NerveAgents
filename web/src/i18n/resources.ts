import enDetail from './detail.en.json'
import zhDetail from './detail.zh.json'
import enSettings from './settings.en.json'
import zhSettings from './settings.zh.json'
import enChat from './chat.en.json'
import enTimeline from './timeline.en.json'
import enApproval from './approval.en.json'
import zhChat from './chat.zh.json'
import zhTimeline from './timeline.zh.json'
import zhApproval from './approval.zh.json'
import enCreate from './create.en.json'
import enLists from './lists.en.json'
import zhCreate from './create.zh.json'
import zhLists from './lists.zh.json'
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
      settings: zhSettings,
      chat: zhChat,
      timeline: zhTimeline,
      detail: zhDetail,
      approval: zhApproval,
      create: zhCreate,
      lists: zhLists,
      projects: zhProjects,
      machines: zhMachines,
      codes: zhCodes,
      errors: zhErrors,
    },
  },
  en: {
    translation: {
      ...en,
      settings: enSettings,
      chat: enChat,
      timeline: enTimeline,
      detail: enDetail,
      approval: enApproval,
      create: enCreate,
      lists: enLists,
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
