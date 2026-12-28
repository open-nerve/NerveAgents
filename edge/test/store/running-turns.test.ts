import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hashPrompt, openRunningTurns, type TurnMark } from '../../src/store/running-turns.js'
import { breakDir, cleanup, expectSyncOrder, modes, tempDir } from './helpers.js'

afterEach(cleanup)

const turn = {
  turnId: 't1',
  agent: 'codex' as const,
  cwd: '/work',
  nativeSessionId: 'n1',
  options: { model: 'large' },
  lastSeq: 4,
  promptHash: hashPrompt('go'),
}
const marked = { sessionId: 's1', ...turn, nativeIds: [], pendingApprovals: [] }

describe('the hash of a message', () => {
  it('is the SHA-256 of its text, exactly as it is', () => {
    // printf 'abc' | sha256sum，printf ' 你好 🙂\r\n' | sha256sum
    expect(hashPrompt('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
    expect(hashPrompt(' 你好 🙂\r\n')).toBe(
      'fb863f2c28050b7d469c4622f9ac857d40579b70fe50be256d4ee51d8b4e7244',
    )
    expect(hashPrompt('abc ')).not.toBe(hashPrompt('abc'))
  })
})

describe('running turns', () => {
  it('survive a restart with their native ids and pending approvals', async () => {
    const dir = await tempDir()
    const first = await openRunningTurns(dir)
    await first.mark('s1', turn)
    await Promise.all([
      first.addNativeId('s1', 'm1'),
      first.addNativeId('s1', 'm2'),
      first.addNativeId('s1', 'm1'),
      first.addApproval('s1', 'a1'),
      first.addApproval('s1', 'a2'),
      first.resolveApproval('s1', 'a1'),
    ])
    const expected = [{ ...marked, nativeIds: ['m1', 'm2'], pendingApprovals: ['a2'] }]
    expect(first.all()).toEqual(expected)
    expect((await openRunningTurns(dir)).all()).toEqual(expected)
    expect(await modes(dir)).toEqual({ '.': 0o700, 's1.json': 0o600 })
  })

  it('start over when marked again and are gone once cleared', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    await turns.addNativeId('s1', 'm1')
    await turns.mark('s1', turn)
    expect(turns.all()).toEqual([marked])
    await turns.clear('s1')
    await turns.clear('s1')
    // 清掉之后迟到的更新不能把标记带回来
    await turns.addNativeId('s1', 'm2')
    await turns.addApproval('s1', 'a2')
    await turns.resolveApproval('s1', 'a2')
    expect(turns.all()).toEqual([])
    expect(await readdir(dir)).toEqual([])
  })

  it('cannot be changed through what was handed in or out', async () => {
    const turns = await openRunningTurns(await tempDir())
    const input = { ...turn, options: { model: 'large' } }
    await turns.mark('s1', input)
    input.options.model = 'changed'
    turns.all()[0]!.nativeIds.push('changed')
    expect(turns.all()).toEqual([marked])
  })

  it('refuses ids that could leave the directory', async () => {
    const turns = await openRunningTurns(await tempDir())
    const invalid = { code: 'invalid_request' }
    await expect(turns.mark('../x', turn)).rejects.toMatchObject(invalid)
    await expect(turns.addNativeId('', 'm')).rejects.toMatchObject(invalid)
    await expect(turns.clear('a'.repeat(65))).rejects.toMatchObject(invalid)
  })

  it('puts a damaged mark aside without touching the others', async () => {
    const dir = await tempDir()
    await (await openRunningTurns(dir)).mark('s1', turn)
    await writeFile(join(dir, 's2.json'), '{"version":1,"turnId":"t2"}')
    const turns = await openRunningTurns(dir)
    expect(turns.damaged).toEqual(['s2'])
    expect(turns.all()).toEqual([marked])
  })

  it.each([
    ['options that are a list', { options: [] }],
    ['an unknown option', { options: { speed: 'fast' } }],
    ['an option that is not a string', { options: { model: 1 } }],
    ['a negative lastSeq', { lastSeq: -1 }],
    ['a fractional lastSeq', { lastSeq: 1.5 }],
    ['no hash of the message', { promptHash: undefined }],
    ['a hash that is something else', { promptHash: 'go' }],
  ])('refuse %s, on reading and on writing', async (_, fields) => {
    const dir = await tempDir()
    const first = await openRunningTurns(dir)
    const bad = { ...turn, ...fields } as unknown as TurnMark
    await expect(first.mark('s1', bad)).rejects.toMatchObject({ code: 'internal' })
    expect(first.all()).toEqual([])
    const file = { version: 1, ...turn, nativeIds: [], pendingApprovals: [], ...fields }
    await writeFile(join(dir, 's1.json'), JSON.stringify(file))
    const turns = await openRunningTurns(dir)
    expect(turns.damaged).toEqual(['s1'])
    expect(turns.all()).toEqual([])
  })

  it('sync the content before putting it in place, then the directory', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    await expectSyncOrder(
      join(dir, 's1.json'),
      () => turns.addNativeId('s1', 'm1'),
      () => turns.mark('other', turn),
    )
  })

  it('throw storage_error when they cannot be written and work again afterwards', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    const restore = await breakDir(dir)
    const storage = { code: 'storage_error' }
    await expect(turns.addNativeId('s1', 'm1')).rejects.toMatchObject(storage)
    await expect(turns.clear('s1')).rejects.toMatchObject(storage)
    expect(turns.all()).toEqual([marked])
    await restore()
    await turns.addNativeId('s1', 'm2')
    expect((await openRunningTurns(dir)).all()).toEqual([{ ...marked, nativeIds: ['m2'] }])
  })
})
