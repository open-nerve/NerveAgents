import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openRunningTurns } from '../../src/store/running-turns.js'
import { breakDir, cleanup, modes, tempDir } from './helpers.js'

afterEach(cleanup)

const turn = {
  turnId: 't1',
  agent: 'codex' as const,
  cwd: '/work',
  nativeSessionId: 'n1',
  options: { model: 'large' },
  lastSeq: 4,
}
const marked = { sessionId: 's1', ...turn, nativeIds: [], pendingApprovals: [] }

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
