import { readFile, stat, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hashPrompt, openRunningTurns, type TurnMark } from '../../src/store/running-turns.js'
import * as files from '../../src/store/files.js'
import { breakDir, ioError, cleanup, expectSyncOrder, modes, tempDir } from './helpers.js'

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
      first.addNativeId('s1', 'm1', '你好 🙂'),
      first.addNativeId('s1', 'm2', 'two'),
      // 写记录没写成再试的时候，又会来一次
      first.addNativeId('s1', 'm1', '你好 🙂'),
      first.addApproval('s1', 'a1'),
      first.addApproval('s1', 'a2'),
      first.resolveApproval('s1', 'a1'),
    ])
    const nativeIds = [
      { nativeId: 'm1', length: 5, hash: hashPrompt('你好 🙂') },
      { nativeId: 'm2', length: 3, hash: hashPrompt('two') },
    ]
    const expected = [{ ...marked, nativeIds, pendingApprovals: ['a2'] }]
    expect(first.all()).toEqual(expected)
    expect((await openRunningTurns(dir)).all()).toEqual(expected)
    expect(await modes(dir)).toEqual({ '.': 0o700, 's1.json': 0o600 })
  })

  it('start over when marked again and are gone once cleared', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    await turns.addNativeId('s1', 'm1', 'one')
    await turns.mark('s1', turn)
    expect(turns.all()).toEqual([marked])
    await turns.clear('s1')
    await turns.clear('s1')
    // 清掉之后迟到的更新不能把标记带回来
    await turns.addNativeId('s1', 'm2', 'two')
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
    turns.all()[0]!.nativeIds.push({ nativeId: 'changed', length: 0, hash: '' })
    expect(turns.all()).toEqual([marked])
  })

  it('ignores a late clear for the previous turn, even while writing the new one', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    const next = turns.mark('s1', { ...turn, turnId: 't2' })
    await turns.clear('s1', 't1')
    await next
    expect((await openRunningTurns(dir)).all()).toEqual([{ ...marked, turnId: 't2' }])
  })

  it('refuses ids that could leave the directory', async () => {
    const turns = await openRunningTurns(await tempDir())
    const invalid = { code: 'invalid_request' }
    await expect(turns.mark('../x', turn)).rejects.toMatchObject(invalid)
    await expect(turns.addNativeId('', 'm', 'x')).rejects.toMatchObject(invalid)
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

  it.each([
    ['only an id', 'm1'],
    ['no id', { length: 1, hash: hashPrompt('x') }],
    ['no length', { nativeId: 'm1', hash: hashPrompt('x') }],
    ['a negative length', { nativeId: 'm1', length: -1, hash: hashPrompt('x') }],
    ['a hash that is something else', { nativeId: 'm1', length: 1, hash: 'x' }],
    ['nothing', null],
  ])('are damaged if there is %s of a message', async (_, message) => {
    const dir = await tempDir()
    await openRunningTurns(dir)
    const file = { version: 1, ...turn, nativeIds: [message], pendingApprovals: [] }
    await writeFile(join(dir, 's1.json'), JSON.stringify(file))
    expect((await openRunningTurns(dir)).damaged).toEqual(['s1'])
  })

  it('sync the content before putting it in place, then the directory', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    await expectSyncOrder(
      join(dir, 's1.json'),
      () => turns.addNativeId('s1', 'm1', 'one'),
      () => turns.mark('other', turn),
    )
  })

  it('throw storage_error when they cannot be written and work again afterwards', async () => {
    const dir = await tempDir()
    const turns = await openRunningTurns(dir)
    await turns.mark('s1', turn)
    const restore = await breakDir(dir)
    const storage = { code: 'storage_error' }
    await expect(turns.addNativeId('s1', 'm1', 'one')).rejects.toMatchObject(storage)
    await expect(turns.clear('s1')).rejects.toMatchObject(storage)
    expect(turns.all()).toEqual([marked])
    await restore()
    await turns.addNativeId('s1', 'm2', 'two')
    expect((await openRunningTurns(dir)).all()).toMatchObject([
      { ...marked, nativeIds: [{ nativeId: 'm2' }] },
    ])
  })
})

const tracking = {
  commandId: 'c1',
  executionId: 'instance',
  delivery: 'prepared' as const,
  before: 'older',
}
it('准备、尝试和已交付分别落盘，后到的回合不能覆盖或误清未收尾的标记', async () => {
  const dir = await tempDir()
  const marks = await openRunningTurns(dir)
  await marks.mark('s1', { ...turn, tracking })
  const first = await openRunningTurns(dir)
  expect(first.all()[0]).toMatchObject({ tracking })
  await expect(first.mark('s1', { ...turn, turnId: 't2' })).rejects.toMatchObject({
    code: 'storage_error',
  })
  await expect(first.advance('s1', 't1', 'delivered')).rejects.toMatchObject({
    code: 'storage_error',
  })
  await first.advance('s1', 't1', 'attempting')
  const again = await openRunningTurns(dir)
  expect(again.all()[0]?.tracking?.delivery).toEqual('attempting')
  await again.advance('s1', 't1', 'delivered')
  await expect(again.advance('s1', 't1', 'attempting')).rejects.toMatchObject({
    code: 'storage_error',
  })
  await again.clear('s1', 'wrong')
  expect((await openRunningTurns(dir)).all()[0]?.tracking?.delivery).toBe('delivered')
  await again.clear('s1', 't1')
  await again.mark('s1', { ...turn, turnId: 't2', tracking })
  await again.clear('s1', 't1')
  expect((await openRunningTurns(dir)).all()[0]?.turnId).toBe('t2')
})
it('新旧标记不能混用，也不能存入未允许的恢复字段', async () => {
  const marks = await openRunningTurns(await tempDir())
  for (const fields of [
    { legacy: true, tracking },
    { tracking: { ...tracking, commandId: '' } },
    { tracking: { ...tracking, before: '/' } },
    { tracking: { ...tracking, extra: 'input' } },
    { tracking, extra: 'output' },
  ]) {
    await expect(marks.mark('s1', { ...turn, ...fields } as TurnMark)).rejects.toMatchObject({
      code: 'internal',
    })
  }
})

it('损坏回合标记保留原件，反复重开不放行，也不增加硬链接', async () => {
  const dir = await tempDir()
  const path = join(dir, 's1.json')
  await openRunningTurns(dir)
  await writeFile(path, '{}')
  for (let i = 0; i < 2; i++) {
    const store = await openRunningTurns(dir)
    expect(store.damaged).toEqual(['s1'])
    await expect(store.mark('s1', { ...turn, tracking })).rejects.toMatchObject({
      code: 'storage_error',
    })
  }
  expect((await stat(path)).nlink).toBe(1)
})

it('新标记改名后目录同步失败，不能覆盖未确认的文件', async () => {
  const dir = await tempDir()
  const store = await openRunningTurns(dir)
  const write = files.writeWhole
  const spy = vi.spyOn(files, 'writeWhole').mockImplementationOnce(async (...args) => {
    await write(...args)
    throw ioError('EIO')
  })
  await expect(store.mark('s1', { ...turn, tracking })).rejects.toMatchObject({
    code: 'storage_error',
  })
  spy.mockRestore()
  expect(JSON.parse(await readFile(join(dir, 's1.json'), 'utf8'))).toMatchObject({ turnId: 't1' })
  await store.clear('s1', 't2')
  await expect(store.mark('s1', { ...turn, tracking, turnId: 't2' })).rejects.toMatchObject({
    code: 'storage_error',
  })
  await store.clear('s1', 't1')
  await store.mark('s1', { ...turn, tracking, turnId: 't2' })
})

it('读取详情只取原回合身份，不复制其他会话、消息进度和审批编号', async () => {
  const turns = await openRunningTurns(await tempDir())
  await turns.mark('s1', {
    ...turn,
    tracking: { commandId: 'cmd', executionId: 'run', delivery: 'prepared' },
  })
  await turns.advance('s1', 't1', 'attempting')
  await turns.advance('s1', 't1', 'delivered')
  await turns.addNativeId('s1', 'm', 'example')
  await turns.addApproval('s1', 'card')
  expect(turns.binding('s1', 'other')).toBeUndefined()
  expect(turns.binding('other', 't1')).toBeUndefined()
  const expected = {
    agent: 'codex',
    cwd: '/work',
    nativeSessionId: 'n1',
    tracking: { executionId: 'run', delivery: 'delivered' },
  }
  const result = turns.binding('s1', 't1')
  expect(result).toEqual(expected)
  result!.tracking!.executionId = 'other'
  expect(turns.binding('s1', 't1')).toEqual(expected)
})
