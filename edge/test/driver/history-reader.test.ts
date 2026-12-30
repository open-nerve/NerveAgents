import { ToolAccess } from '../../src/driver/acp/tool-access.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { HistoryReader } from '../../src/driver/acp/history-reader.js'

const program = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const { TEST_HOME:root, SCENARIO:how } = process.env
fs.appendFileSync(root+'/pids',process.pid+'\n')
const output = msg => process.stdout.write(JSON.stringify(msg)+'\n')
const rows = (start,n) => Array.from({length:n},(_,i)=>({id:'turn_'+(start-i),itemsView:'notLoaded',items:[]}))
let page = 0
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  fs.appendFileSync(root+'/requests',line+'\n')
  const {method,params,id} = JSON.parse(line)
  if(method==='initialized')return
  if(method==='initialize'){
    if(how==='exit')process.exit(1)
    if(how==='endless'){process.on('SIGTERM',()=>{});return}
    if(how==='garbage')return process.stdout.write(Buffer.from([255,10]))
    if(how==='huge')return process.stdout.write('x'.repeat(8*1024*1024+1))
    if(how==='unknown')return output({method:'command/approval',id:1})
    if(how==='mismatch')return output({id:id+1,result:{}})
    output({method:'warning',params:{message:'excluded'}})
    return output({id,result:{userAgent:how==='version'?'nerveagents/0.999.0 (Linux)':'nerveagents/0.179.0 (Linux)'}})
  }
  if(method==='thread/read'){
    if(how==='error')return output({id,error:{code:-32601,message:'excluded'}})
    return output({id,result:{thread:{...(how==='branch'&&{branchId:'foreign'}),id:how==='other'?'other':'thread',preview:'excluded',
      cwd:how==='cwd'?'/other':'/project',turns:how==='prefetch'?[1]:[],historyMode:how==='legacy'?'legacy':'paginated'}}})
  }
  if(method==='thread/turns/list'){
    page++
    const more = how==='overflow'||how==='loop'||!params.cursor
    const nextCursor = more?how==='loop'?'cursor':'cursor'+page:null
    const itemsRevision = (how==='race'&&page===1)||how==='unstable'&&page%2===1?'old':'current'
    const data=how==='overflow'||how==='loop'?rows(300-(page-1)*50,50)
      :params.cursor?rows(how==='race'&&page===2?3:4,4):rows(itemsRevision==='old'?53:54,params.limit)
    if(how==='duplicate'&&params.cursor)data[0].id='turn_5'
    if(how==='tail')data[3].id='turn_54'
    if(how==='body')data[0].items=[1]
    if(how==='view')delete data[0].itemsView
    if(how==='row')data[0].threadId='other'
    return output({id,result:{...(how==='wrongPage'&&{threadId:'other'}),data,nextCursor,itemsRevision}})
  }
  if(method==='thread/items/read'&&how==='hangItem')return
  if(method==='thread/items/read'&&how==='forks')
    return output({id,result:JSON.parse(fs.readFileSync(root+'/items','utf8'))})
  if(method==='thread/items/read')return output({id,result:{data:[{turnId:params.turnId,item:{id:params.itemIds[0],type:'commandExecution',command:'sample',status:'completed',aggregatedOutput:'ok',cwd:'/project'}}]}})
  process.exit(3)
})
`
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function setup(how = '') {
  const root = await mkdtemp(join(tmpdir(), 'na-reader-'))
  roots.push(root)
  const cliPath = join(root, 'cli.cjs')
  await writeFile(cliPath, program, { mode: 0o700 })
  const reader = new HistoryReader({
    cliPath,
    verifiedCliVersion: '0.179.0',
    env: { TEST_HOME: root, SCENARIO: how },
  })
  const open = (signal = AbortSignal.timeout(3000)) => reader.open('thread', '/project', signal)
  const requests = async () =>
    (await readFile(join(root, 'requests'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: unknown })
  return {
    reader,
    open,
    requests,
    root,
    access: new ToolAccess({
      cliPath,
      env: { TEST_HOME: root, SCENARIO: how },
      verifiedCliVersion: '0.179.0',
    }),
  }
}
it('仅取元数据和未加载正文的目录，点击时才查指定条目', async () => {
  const { open, requests } = await setup()
  const thread = await open()
  try {
    expect(await thread.latest()).toBe('turn_54')
    expect((await thread.directory('turn_4')).turns).toHaveLength(51)
    const sent = await requests()
    expect(sent.map((x) => x.method)).toEqual([
      'initialize',
      'initialized',
      'thread/read',
      ...Array<string>(3).fill('thread/turns/list'),
    ])
    expect(sent[0]?.params).toMatchObject({ capabilities: { experimentalApi: true } })
    expect(sent[2]?.params).toEqual({ threadId: 'thread', includeTurns: false })
    expect(sent[3]?.params).toEqual({
      threadId: 'thread',
      sortDirection: 'desc',
      limit: 1,
      itemsView: 'notLoaded',
    })
    expect(sent[5]?.params).toEqual({
      threadId: 'thread',
      sortDirection: 'desc',
      limit: 50,
      cursor: 'cursor2',
      itemsView: 'notLoaded',
    })
    await thread.item('turn_12', 'call_2')
    expect((await requests()).at(-1)).toEqual({
      id: 6,
      method: 'thread/items/read',
      params: { threadId: 'thread', turnId: 'turn_12', itemIds: ['call_2'], deferImages: true },
    })
  } finally {
    await thread.close()
  }
})
it('翻页时目录有变，舍弃整组后重取 50 和 4', async () => {
  const { open, requests } = await setup('race')
  const thread = await open()
  try {
    const dir = await thread.directory()
    expect(dir).toEqual({
      turns: Array.from({ length: 54 }, (_, i) => 'turn_' + (54 - i)),
      revision: 'current',
      complete: true,
    })
    expect((await requests()).filter((r) => r.method === 'thread/turns/list')).toHaveLength(4)
  } finally {
    await thread.close()
  }
})
it.each([
  'loop',
  'row',
  'wrongPage',
  'duplicate',
  'body',
  'view',
  'overflow',
  'unstable',
  'missing',
])('不凑出不完整目录 %s', async (how) => {
  const { open, requests } = await setup(how)
  const thread = await open()
  try {
    await expect(
      thread.directory(['row', 'wrongPage'].includes(how) ? 'turn_53' : 'absent'),
    ).rejects.toThrow('unavailable')
    expect(
      (await requests()).filter((r) => r.method === 'thread/turns/list').length,
    ).toBeLessThanOrEqual(4)
  } finally {
    await thread.close()
  }
})
it.each([
  'other',
  'version',
  'branch',
  'cwd',
  'error',
  'prefetch',
  'unknown',
  'mismatch',
  'exit',
  'huge',
  'garbage',
  'legacy',
])('拒绝无效的读取 %s', async (how) => {
  const { open } = await setup(how)
  await expect(open()).rejects.toThrow(how === 'legacy' ? 'unsupported' : 'unavailable')
})
it('取消在途任务时清理读进程，已取消的不再发起', async () => {
  const { open, root } = await setup('endless')
  const controller = new AbortController()
  const wait = open(controller.signal)
  for (let i = 0; i < 100; i++) {
    if (
      await readFile(join(root, 'requests')).then(
        () => true,
        () => false,
      )
    )
      break
    await sleep(10)
  }
  controller.abort()
  await expect(wait).rejects.toThrow('cancelled')
  await expect(open(controller.signal)).rejects.toThrow('cancelled')
  const pid = await readFile(join(root, 'pids'), 'utf8')
  expect(pid).toMatch(/^\d+\n$/)
  expect(() => process.kill(Number(pid), 0)).toThrow()
})
it('已命中旧边界也要核对同页剩余部分没有重复编号', async () => {
  const { open } = await setup('tail')
  const thread = await open()
  try {
    await expect(thread.directory('turn_53')).rejects.toThrow('unavailable')
  } finally {
    await thread.close()
  }
})

const bound = {
  driver: 'codex',
  format: 1,
  scopeId: 'scope',
  itemId: 'call_2',
  itemType: 'commandExecution',
  state: 'confirmed',
  nativeTurnId: 'turn_12',
  threadId: 'thread',
  bindingVersion: 2,
} as const
const context = {
  cwd: '/project',
  callKey: 'key',
  phase: 'history' as const,
  authorized: async () => true,
}
const status = { installed: true, kind: 'codex' as const, version: '0.179.0', signedIn: true }
it('历史查询只读当前引用，先后复查访问权，不用用户当前目录代替旧目录', async () => {
  const { access, requests } = await setup()
  const read = (state = context) =>
    access.read(bound, state, Date.now() + 2000, new AbortController().signal)
  expect((await read()).detail?.blocks[0]?.text).toBe('sample')
  expect((await read({ ...context, cwd: '/other' })).ok).toBe(false)
  let n = 0
  expect((await read({ ...context, authorized: async () => ++n === 1 })).ok).toBe(false)
  expect((await read({ ...context, authorized: async () => false })).ok).toBe(false)
  expect(
    (
      await access.read(
        { ...bound, state: 'conflict' },
        context,
        Date.now() + 2000,
        new AbortController().signal,
      )
    ).ok,
  ).toBe(false)
  expect((await requests()).filter((x) => x.method === 'thread/items/read')).toHaveLength(2)
})
it('S24 分支复用原回合与调用编号，旧引用不能借当前分支的结果', async () => {
  const { access, requests, root } = await setup('forks')
  const read = async (response: object) => {
    await writeFile(join(root, 'items'), JSON.stringify(response))
    return access.read(bound, context, Date.now() + 2000, AbortSignal.timeout(2000))
  }
  const output = (text: string) => ({
    turnId: 'turn_12',
    item: {
      id: 'call_2',
      type: 'commandExecution',
      status: 'completed',
      command: 'sample',
      cwd: '/project',
      aggregatedOutput: text,
    },
  })
  const before = output('original result')
  expect((await read({ data: [before] })).detail?.blocks[1]?.text).toBe('original result')

  // Codex 格式 1 没有分支依据。即使后来只剩一个同号候选，仍然无法证明归属。
  const original = { ...before, branchId: 'original' }
  const current = { ...output('current result'), branchId: 'current' }
  const replies = [
    { data: [original, current] },
    { data: [current, original] },
    { data: [original] },
    { data: [current] },
    { branchId: 'current', data: [output('current result')] },
    { data: [{ turnId: 'turn_12', item: { ...current.item, branchId: 'current' } }] },
  ]
  for (const reply of replies)
    expect(await read(reply)).toStrictEqual({ ok: false, reason: 'ambiguous' })
  const calls = (await requests()).filter((r) => r.method === 'thread/items/read')
  expect(calls).toHaveLength(1 + replies.length)
  for (const call of calls)
    expect(call.params).toMatchObject({
      threadId: 'thread',
      turnId: 'turn_12',
      itemIds: ['call_2'],
    })
})
it('冲突取消原调用的在途读取，此后不发送请求', async () => {
  const { access, requests } = await setup('hangItem')
  const read = () => access.read(bound, context, Date.now() + 3000, new AbortController().signal)
  const pending = read()
  await vi.waitFor(
    async () => expect((await requests()).at(-1)?.method).toBe('thread/items/read'),
    { timeout: 2000 },
  )
  access.invalidate('key')
  expect(await pending).toEqual({ ok: false, reason: 'stale' })
  expect((await read()).ok).toBe(false)
  expect((await requests()).filter((x) => x.method === 'thread/items/read')).toHaveLength(1)
})
it('检查当前版本和分项能力，不能用单次错误判断记录已被清理', async () => {
  const { access, requests } = await setup('error')
  const caps = await access.capabilities(status, AbortSignal.timeout(2000))
  expect(caps.map((c) => c.itemType)).toEqual(['commandExecution', 'fileChange', 'mcpToolCall'])
  expect((await requests()).map((r) => r.method)).toEqual(['initialize', 'initialized'])
  expect(
    await access.capabilities({ ...status, version: '0.160.0' }, AbortSignal.timeout(2000)),
  ).toEqual([])
  expect(await access.read(bound, context, Date.now() + 2000, AbortSignal.timeout(2000))).toEqual({
    ok: false,
    reason: 'unavailable',
  })
})
it('原生调用结束即清除片段，只能核对自己的运行引用', async () => {
  const { access } = await setup()
  const row = {
    type: 'activity',
    executionId: 'run',
    first: true,
    summary: {
      action: 'run_command',
      runtime: 'input_output',
      history: 'input_output',
      status: 'running',
    },
    callKey: 'key',
    ref: bound,
  } as const
  access.observe(row, '/project', { toolCallId: 'call_2', rawInput: { command: 'sample' } })
  const read = (callKey: string) =>
    access.read(
      bound,
      { ...context, phase: 'runtime', callKey, executionId: 'run' },
      Date.now() + 1000,
      AbortSignal.timeout(2000),
    )
  expect((await access.read(bound, context, Date.now() + 2000, AbortSignal.timeout(2000))).ok).toBe(
    false,
  )
  expect(
    (
      await access.read(
        bound,
        { ...context, phase: 'runtime', executionId: 'other' },
        Date.now() + 1000,
        AbortSignal.timeout(2000),
      )
    ).ok,
  ).toBe(false)
  expect(
    (
      await access.read(
        bound,
        { ...context, phase: 'runtime' },
        Date.now() + 1000,
        AbortSignal.timeout(2000),
      )
    ).ok,
  ).toBe(false)
  expect((await read('key')).detail?.blocks[0]?.text).toBe('sample')
  expect((await read('other')).ok).toBe(false)
  access.observe({ ...row, summary: { ...row.summary, status: 'succeeded' } }, '/project')
  expect(await read('key')).toEqual({ ok: false, reason: 'finished' })
})

it('等待权限复查也受截止时间限制', async () => {
  const { access } = await setup()
  const request = access.read(
    bound,
    { ...context, authorized: async () => new Promise<boolean>(() => {}) },
    Date.now() + 30,
    AbortSignal.timeout(2000),
  )
  expect(await Promise.race([request, sleep(400)])).toEqual({ ok: false, reason: 'timeout' })
})

it('大量冲突也不能让早先已经作废的调用重新可查', async () => {
  const { access } = await setup()
  access.invalidate('key')
  for (let i = 0; i < 4097; i++) access.invalidate('other' + i)
  expect(await access.read(bound, context, Date.now() + 2000, AbortSignal.timeout(2000))).toEqual({
    ok: false,
    reason: 'stale',
  })
})

it('超过两轮容量的已逐出片段，后续增量仍然说明缺口', async () => {
  const { access } = await setup()
  const observe = (i: number, data: string) =>
    access.observe(
      {
        type: 'activity',
        executionId: 'run',
        first: data === 'start',
        callKey: 'c' + i,
        ref: bound,
        summary: {
          action: 'run_command',
          runtime: 'input_output',
          history: 'input_output',
          status: 'running',
        },
      },
      '/project',
      { toolCallId: 'call_2', _meta: { terminal_output_delta: { data, terminal_id: 'call_2' } } },
    )
  for (let i = 0; i < 8194; i++) observe(i, 'start')
  observe(0, 'end')
  const result = await access.read(
    bound,
    { ...context, phase: 'runtime', callKey: 'c0', executionId: 'run' },
    Date.now() + 1000,
    AbortSignal.timeout(1000),
  )
  expect(result.detail?.truncated).toBe(true)
  expect(result.detail?.blocks.slice(-2)).toEqual([
    { kind: 'output', state: 'omitted' },
    { kind: 'output', state: 'present', text: 'end' },
  ])
})
