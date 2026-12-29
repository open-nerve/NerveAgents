import { ERROR_CODES, type ErrorCode } from '@nerveagents/protocol'
import { expect, it } from 'vitest'
import { createI18n } from '../i18n/index.js'
import { errorText } from './errors.js'

it.each(['zh', 'en'] as const)(
  'explains every protocol error in %s without a fallback',
  async (lng) => {
    const i18n = await createI18n(lng)
    const messages = i18n.getResource(lng, 'translation', 'errors') as Record<ErrorCode, unknown>
    expect(Object.keys(messages).sort()).toEqual([...ERROR_CODES].sort())
    for (const code of ERROR_CODES) {
      const text = errorText(code, i18n.t)
      expect(text, code).toEqual(messages[code])
      expect(Object.keys(text).sort(), code).toEqual(['action', 'impact', 'what'])
      for (const field of [text.what, text.impact, text.action]) {
        expect(field, code).toMatch(/\S/)
        expect(field, code).not.toContain('errors.')
        if (lng === 'zh') expect(field, code).toMatch(/\p{Script=Han}/u)
        else expect(field, code).toMatch(/[a-z]/i)
      }
    }
  },
)

it('distinguishes an undelivered command from a lost reply, even after switching languages', async () => {
  const i18n = await createI18n('zh')
  expect(errorText('command_undelivered', i18n.t).impact).toContain('没有执行')
  expect(errorText('command_result_unknown', i18n.t).action).toContain('不要重复')
  await i18n.changeLanguage('en')
  expect(errorText('command_undelivered', i18n.t).impact).toMatch(/did not run/i)
  expect(errorText('command_result_unknown', i18n.t).action).toMatch(/do not repeat/i)
})

it('gives specific next steps for machine, session and directory problems', async () => {
  const { t } = await createI18n('zh')
  expect(errorText('machine_offline', t).action).toContain('稍后')
  expect(errorText('session_in_use', t).action).toContain('终端')
  expect(errorText('native_session_lost', t).action).toContain('新建')
  expect(errorText('dir_not_responding', t).action).toContain('网络盘')
  expect(errorText('agent_command_not_allowed', t).what).toContain('账号')
})

it('uses a local message for an unknown code from a newer server', async () => {
  const { t } = await createI18n('en')
  expect(errorText('newer_code' as ErrorCode, t)).toEqual(errorText('internal', t))
})
