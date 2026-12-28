import { readdir } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { codexProfile } from '../../src/agents/codex.js'
import { cleanup, start, type Started } from './helpers.js'

afterEach(cleanup)

/** agent 收到的消息，原样 */
const received = async (s: Started) =>
  (await s.f.log())
    .filter((entry) => entry.method === 'session/prompt')
    .map((entry) => (entry.params as { prompt: { text: string }[] }).prompt[0]?.text)

const MESSAGE = (name: string) =>
  `/${name} is not passed on: it touches the account that the agent CLI is signed in with`

describe('a command that touches the account', { timeout: 30_000 }, () => {
  it('is blocked for Codex when it shows the account or signs out', () => {
    expect(codexProfile({}).blockedCommands).toEqual(['status', 'logout'])
  })

  it.each([
    ['/status', 'status'],
    ['/logout', 'logout'],
    ['  \n\t/status', 'status'],
    ['\ufeff\u00a0/logout', 'logout'],
    ['/STATUS ', 'status'],
    ['/LogOut', 'logout'],
    ['/status my secret', 'status'],
    ['/logout\nmy secret', 'logout'],
    ['/status\u00a0my secret', 'status'],
    // 适配器在斜杠后面也去掉空白
    ['/ status', 'status'],
    [' / \n\tLOGOUT my secret', 'logout'],
  ])('is not passed on: %j', async (text, name) => {
    const s = await start()
    const error = await s.prompt({ text }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'agent_command_not_allowed', message: MESSAGE(name) })
    // 像没有发生过一样
    expect(await s.f.log()).toEqual([])
    expect(s.opened).toEqual([])
    expect(s.records()).toEqual([])
    expect(await readdir(s.spoolDir)).toEqual([])
    expect(await readdir(s.marksDir)).toEqual([])
    expect(s.manager.runningTurns()).toEqual([])
    expect([s.live, s.info, s.logs]).toEqual([[], [], []])
    await s.expectWorks()
    expect(await received(s)).toEqual(['go'])
  })

  it('leaves an open session and its running turn alone', async () => {
    const s = await start({
      turns: [
        [
          { do: 'message', id: 'm1', parts: ['a'] },
          { do: 'gate', file: 'go' },
        ],
      ],
    })
    await s.prompt({ text: 'first' })
    const before = s.records()
    await expect(s.prompt({ text: '/status' })).rejects.toMatchObject({
      code: 'agent_command_not_allowed',
    })
    expect(s.records()).toEqual(before)
    expect(s.manager.runningTurns()).toEqual([{ sessionId: 's1', turnId: 't1' }])
    await s.manager.cancel('s1', 't1')
    await s.ended('t1')
    await expect(s.prompt({ text: '/logout' })).rejects.toMatchObject({
      code: 'agent_command_not_allowed',
    })
    await s.expectWorks()
    expect(await received(s)).toEqual(['first', 'go'])
  })

  it('is only what the message starts with', async () => {
    const texts = [
      ...['/compact', '/compact /status', '/statusx', '/status-line', '/status/x', '//status'],
      ...['please run /status', 'status', '"/logout"', '/', '/ '],
    ]
    const s = await start()
    for (const text of texts) {
      const turnId = await s.prompt({ text })
      expect((await s.ended(turnId)).at(-1)!.body).toMatchObject({ reason: 'completed' })
    }
    expect(await received(s)).toEqual(texts)
  })
})
