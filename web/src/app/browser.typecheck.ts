// 只做类型检查。这里的两种误用必须产生错误。
import type { TFunction } from 'i18next'

export function checkBrowserTypes(t: TFunction) {
  // @ts-expect-error 页面不能使用 Node 的全局变量
  void process.env
  // @ts-expect-error 文案拼错了也要报错
  t('login.missingKey')
}
