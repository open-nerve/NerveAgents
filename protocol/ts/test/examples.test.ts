import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  branchesOf,
  definition,
  definitionNames,
  enumOf,
  isClosed,
  isObject,
  loadSchemas,
  protocolDir,
  unionNames,
  validatorFor,
} from './schemas.js'

const ERROR_CODES_IN_PLAN = [
  'machine_offline',
  'dir_not_found',
  'dir_not_a_directory',
  'dir_not_allowed',
  'dir_duplicate',
  'agent_not_installed',
  'agent_not_signed_in',
  'agent_version_too_old',
  'turn_in_progress',
  'no_turn_in_progress',
  'session_not_found',
  'approval_not_pending',
  'option_invalid',
  'adapter_exited',
  'command_undelivered',
  'spool_full',
  'storage_error',
  'unauthorized',
  'rate_limited',
  'invalid_request',
  'internal',
]

/** 每个联合类型应有的成员。成员少了，只按现存成员去查的测试是发现不了的 */
const UNIONS: Record<string, string[]> = {
  DurableRecord: [
    'AgentMessageRecord',
    'ApprovalRequestedRecord',
    'ApprovalResolvedRecord',
    'TurnEndRecord',
    'NoticeRecord',
  ],
  LiveEvent: ['MessageDeltaEvent', 'ActivityEvent', 'UsageEvent'],
  Command: [
    'CheckDirCommand',
    'ListOptionsCommand',
    'PromptCommand',
    'CancelCommand',
    'AnswerApprovalCommand',
    'SetOptionCommand',
    'CloseSessionCommand',
  ],
  EdgeToCenter: [
    'Hello',
    'MachineStatus',
    'Records',
    'SessionInfo',
    'Live',
    'CommandResult',
    'CommandsState',
  ],
  CenterToEdge: [
    'HelloOK',
    'HelloRejected',
    'RecordsAck',
    'SessionGone',
    'Watch',
    'Command',
    'CommandResultAck',
    'CommandsPending',
  ],
  TimelineRecord: [
    'UserMessageTimelineRecord',
    'AgentMessageTimelineRecord',
    'ApprovalTimelineRecord',
    'TurnEndTimelineRecord',
    'NoticeTimelineRecord',
  ],
  WebToCenter: ['Subscribe', 'Unsubscribe'],
  CenterToWeb: [
    'RecordPush',
    'TurnPush',
    'ApprovalPush',
    'LivePush',
    'SessionPush',
    'CommandPush',
    'MachinePush',
  ],
}

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

/** `[显示名, 定义名, 路径]` */
function files(dir: string): [string, string, string][] {
  const root = join(protocolDir, dir)
  return readdirSync(root).flatMap((def) =>
    readdirSync(join(root, def)).map((file): [string, string, string] => [
      `${def}/${file.replace(/\.json$/, '')}`,
      def,
      join(root, def, file),
    ]),
  )
}

/** 联合类型里套着联合类型时（`CenterToEdge` 里的 `Command`），一直展开到具体的消息 */
function leavesOf(union: string): string[] {
  return branchesOf(union).flatMap((b) => (unionNames().includes(b) ? leavesOf(b) : [b]))
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** 值里每一层的对象（包括数组里的），连同它们的位置 */
function objectsIn(value: Json, path = ''): [string, Record<string, Json>][] {
  if (value === null || typeof value !== 'object') return []
  const children = Object.entries(value).flatMap(([key, child]) =>
    objectsIn(child, `${path}/${key}`),
  )
  return Array.isArray(value) ? children : [[path, value], ...children]
}

/** 对某一层的某个对象做一处改动，返回改动后的副本 */
function mutate(value: Json, index: number, change: (o: Record<string, Json>) => void): Json {
  const copy = structuredClone(value)
  change(objectsIn(copy)[index]![1])
  return copy
}

/** `minimal` 示例只带必填字段，嵌套的对象也一样 */
const minimals = () => files('examples').filter(([name]) => name.endsWith('/minimal'))

describe('examples', () => {
  it.each(files('examples'))('%s is valid', (_, def, path) => {
    const validate = validatorFor(def)
    expect(validate(read(path)), JSON.stringify(validate.errors)).toBe(true)
  })

  it.each(files('examples-invalid'))('%s is rejected for the stated reason', (_, def, path) => {
    const { expect: want, value } = read(path)
    const validate = validatorFor(def)
    expect(validate(value)).toBe(false)
    expect(validate.errors).toContainEqual(
      expect.objectContaining({ keyword: want.keyword, instancePath: want.path }),
    )
  })

  it('every definition that is not a union has a valid example', () => {
    const covered = new Set(files('examples').map(([, def]) => def))
    const missing = definitionNames().filter(
      (n) => !unionNames().includes(n) && isObject(n) && !covered.has(n),
    )
    expect(missing).toEqual([])
  })

  it('every object definition has a minimal example', () => {
    const covered = new Set(minimals().map(([, def]) => def))
    expect(definitionNames().filter((n) => isObject(n) && !covered.has(n))).toEqual([])
  })

  // 必填字段变成可选时，这里会失败；minimal 示例里混进了可选字段也会失败
  it.each(minimals())('%s is rejected without any one of its fields', (_, def, path) => {
    const value = read(path) as Json
    const validate = validatorFor(def)
    const accepted = objectsIn(value).flatMap(([at, object], i) =>
      Object.keys(object)
        .filter((key) => validate(mutate(value, i, (o) => delete o[key])))
        .map((key) => `${at}/${key}`),
    )
    expect(accepted).toEqual([])
  })

  // 握手的两条消息按设计接受未知字段
  it.each(minimals().filter(([, def]) => isClosed(def)))(
    '%s is rejected with an unknown field at any depth',
    (_, def, path) => {
      const value = read(path) as Json
      const validate = validatorFor(def)
      const accepted = objectsIn(value).flatMap(([at], i) =>
        validate(mutate(value, i, (o) => (o['unknownField'] = 1))) ? [at || '/'] : [],
      )
      expect(accepted).toEqual([])
    },
  )

  it('every message, record and command also passes as a member of its union', () => {
    for (const union of unionNames())
      for (const branch of leavesOf(union))
        for (const [, , path] of files('examples').filter(([, def]) => def === branch))
          expect(validatorFor(union)(read(path)), `${union} ${path}`).toBe(true)
  })
})

describe('definitions', () => {
  it('have unique names across files', () => {
    expect(definitionNames()).toEqual([...new Set(definitionNames())])
  })

  it('all compile in strict mode', () => {
    for (const name of definitionNames()) expect(validatorFor(name), name).toBeTypeOf('function')
  })

  it('reject unknown fields, except the two handshake messages', () => {
    // 版本不同的一方可能多带字段，握手的两条消息必须任何版本都读得懂
    const open = definitionNames().filter((n) => isObject(n) && !isClosed(n))
    expect(open.sort()).toEqual(['Hello', 'HelloRejected'])
  })

  it('list exactly the agreed members of every union', () => {
    expect(unionNames().sort()).toEqual(Object.keys(UNIONS).sort())
    for (const [union, members] of Object.entries(UNIONS))
      expect(branchesOf(union).sort(), union).toEqual([...members].sort())
  })

  it('have one command for every command kind', () => {
    const kinds = branchesOf('Command').flatMap(
      (name) => (definition(name)['properties'] as { kind: { enum: string[] } }).kind.enum,
    )
    expect(kinds.sort()).toEqual(enumOf('CommandKind').sort())
  })

  it('keep repeated fields identical', () => {
    // 不允许多字段的对象没法扩展，这些字段只能各写一遍
    const without = (name: string, ...omit: string[]) => {
      const def = definition(name)
      const properties = def['properties'] as Record<string, unknown>
      return {
        ...def,
        description: undefined,
        required: (def['required'] as string[]).filter((k) => !omit.includes(k)).sort(),
        properties: Object.fromEntries(
          Object.entries(properties).filter(([k]) => !omit.includes(k)),
        ),
      }
    }
    expect(without('ApprovalBody', 'state')).toEqual(without('ApprovalRequestedBody'))
    expect(without('SeenCommand')).toEqual(without('CommandResult', 'type'))
    for (const union of ['DurableRecord', 'TimelineRecord']) {
      const [first, ...rest] = branchesOf(union).map((name) => without(name, 'kind', 'body'))
      for (const envelope of rest) expect(envelope, union).toEqual(first)
    }
  })

  it('use one time pattern everywhere', () => {
    const patterns: string[] = []
    JSON.stringify(loadSchemas(), (key, value: unknown) => {
      if (key === 'pattern') patterns.push(value as string)
      return value
    })
    expect([...new Set(patterns)]).toEqual([definition('Timestamp')['pattern']])
  })

  it('list exactly the agreed error codes', () => {
    expect(enumOf('ErrorCode').sort()).toEqual(ERROR_CODES_IN_PLAN.sort())
  })
})
