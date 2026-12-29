import { ERROR_CODES, type ErrorCode } from '@nerveagents/protocol'
import type { TFunction } from 'i18next'

/** 只按已知代码查本地文案，不向页面传递服务端的原始报错。 */
export function errorText(code: ErrorCode, t: TFunction) {
  const key = ERROR_CODES.includes(code) ? code : 'internal'
  return {
    what: t(`errors.${key}.what`),
    impact: t(`errors.${key}.impact`),
    action: t(`errors.${key}.action`),
  }
}
