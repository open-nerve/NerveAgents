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
  leavesOf,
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
  'dir_not_responding',
  'dir_duplicate',
  'agent_not_installed',
  'agent_not_signed_in',
  'agent_version_too_old',
  'agent_command_not_allowed',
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
  'command_result_unknown',
  'machine_not_found',
  'project_not_found',
  'native_session_lost',
  'enroll_code_invalid',
  'enroll_code_expired',
  'enroll_code_used',
  'enroll_code_revoked',
  'password_incorrect',
  'password_too_weak',
  'origin_mismatch',
  'session_in_use',
]

/** 每个联合类型应有的成员。成员少了，只按现存成员去查的测试是发现不了的 */
const UNIONS: Record<string, string[]> = {
  DurableRecord: [
    'AgentMessageRecord',
    'ApprovalRequestedRecord',
    'ApprovalResolvedRecord',
    'TurnEndRecord',
    'NoticeRecord',
    'ToolTrackingRecord',
    'ToolCallRecord',
    'ToolUpdateRecord',
    'ToolScopeRecord',
    'ApprovalLinkRecord',
  ],
  LiveEvent: ['MessageDeltaEvent', 'UsageEvent'],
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
    'ToolDetailResult',
  ],
  CenterToEdge: [
    'HelloOK',
    'HelloRejected',
    'RecordsAck',
    'RecordsPaused',
    'SessionGone',
    'Watch',
    'Command',
    'CommandResultAck',
    'CommandsPending',
    'ToolDetailRead',
    'ToolDetailCancel',
  ],
  TimelineRecord: [
    'UserMessageTimelineRecord',
    'AgentMessageTimelineRecord',
    'ApprovalTimelineRecord',
    'TurnEndTimelineRecord',
    'NoticeTimelineRecord',
  ],
  HistoryRecord: [
    'HistoryUserMessage',
    'HistoryAgentMessage',
    'HistoryNotice',
    'HistoryTurnEnd',
    'ApprovalRow',
    'SegmentRow',
  ],
  SegmentMember: ['ToolRow', 'ApprovalRow'],
  TimelineChange: ['HistoryRecord', 'TurnCoverage'],
  CenterToWebV2: [
    'SubscribedPushV2',
    'TimelineChangedPush',
    'TurnPush',
    'LivePush',
    'SessionPush',
    'CommandPush',
    'MachinePush',
    'SessionRemovedPush',
    'MachineRemovedPush',
    'KeepalivePush',
  ],
  WebToCenter: ['Subscribe', 'Unsubscribe'],
  CenterToWeb: [
    'SubscribedPush',
    'RecordPush',
    'TurnPush',
    'ApprovalPush',
    'LivePush',
    'SessionPush',
    'CommandPush',
    'MachinePush',
    'SessionRemovedPush',
    'MachineRemovedPush',
    'KeepalivePush',
  ],
}

/**
 * 握手的两条消息，不含说明。版本不同的两端靠它们认出对方，一旦发布就**永远不能改**：
 * 不能增删字段、改类型或必填项，取值清单也不能增减
 */
const FROZEN_HANDSHAKE = {
  Hello: {
    type: 'object',
    required: ['type', 'protocolVersion', 'edgeVersion', 'machineId', 'credential'],
    properties: {
      type: { type: 'string', enum: ['hello'] },
      protocolVersion: { type: 'integer', minimum: 1 },
      edgeVersion: { type: 'string', minLength: 1 },
      machineId: { type: 'string', minLength: 1 },
      credential: { type: 'string', minLength: 1 },
    },
  },
  HelloRejected: {
    type: 'object',
    required: ['type', 'reason', 'message'],
    properties: {
      type: { type: 'string', enum: ['hello_rejected'] },
      reason: { type: 'string', enum: ['protocol_mismatch', 'credential_invalid'] },
      requiredProtocolVersion: { type: 'integer', minimum: 1 },
      message: { type: 'string' },
    },
  },
}

/** 允许为空的字符串字段，按原因分组。其余的字符串字段都要有 `enum`、`pattern` 或 `minLength` */
const MAY_BE_EMPTY = {
  // agent 或适配器给出的文字，原样转交。拒绝空串会让整条记录永远发不出去
  'text of the agent, passed on as it is': [
    'ApprovalRequestedBody.toolKind',
    'ApprovalRequestedBody.title',
    'ApprovalBody.toolKind',
    'ApprovalBody.title',
    'ApprovalDetail.command',
    'ApprovalOption.label',
    'Choice.label',
    'Choice.description',
    'TurnEndBody.message',
  ],
  // 实时片段是整段文字的一截，agent 可能给出空的一截
  'a piece of a message': ['MessageDeltaEvent.text'],
  // 原来没有内容或者改完是空文件
  'content of a file': ['FileDiff.oldText', 'FileDiff.newText'],
  // 给人看的说明，程序只认代码；说明缺了不该让整条消息作废
  'explanation next to a code': ['ErrorDetail.message', 'NoticeBody.message'],
  // 握手已经冻结，不加以后可能要放宽的限制
  'frozen handshake': ['HelloRejected.message'],
}

interface Node {
  type?: string | string[]
  enum?: unknown
  pattern?: unknown
  minLength?: unknown
  properties?: Record<string, Node>
  items?: Node
  oneOf?: Node[]
}

/** 定义里没有任何限制的字符串字段，名字是 `定义.字段`，列表项记在它所在的字段上 */
function unlimitedStrings(): string[] {
  const found = new Set<string>()
  const walk = (node: Node, at: string) => {
    const isString = [node.type].flat().includes('string')
    if (isString && !node.enum && !node.pattern && !node.minLength) found.add(at)
    for (const [field, child] of Object.entries(node.properties ?? {}))
      walk(child, `${at}.${field}`)
    for (const child of [node.items ?? [], node.oneOf ?? []].flat()) walk(child, at)
  }
  for (const name of definitionNames()) walk(definition(name) as Node, name)
  return [...found]
}

/** 去掉每一层的说明，只留决定接受什么的部分 */
const withoutDescriptions = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value), (key, v: unknown) =>
    key === 'description' && typeof v === 'string' ? undefined : v,
  )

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
      if (name === 'ApprovalRequestedRecord') {
        expect(def['dependentRequired']).toEqual({ callKey: ['eventId'] })
        delete def['dependentRequired']
      }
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
    expect(withoutDescriptions(without('NoticeBody'))).toEqual(
      withoutDescriptions(without('ErrorDetail')),
    )
    // 有意的差别：只有 agent 消息带它在 agent 那边的编号
    const own: Record<string, string> = {
      AgentMessageRecord: 'nativeId',
      AgentMessageTimelineRecord: 'messageId',
    }
    for (const [name, field] of Object.entries(own))
      expect(definition(name)['required'], name).toContain(field)
    for (const union of ['DurableRecord', 'TimelineRecord']) {
      const [first, ...rest] = branchesOf(union).map((name) =>
        without(name, 'kind', 'body', 'eventId', 'callKey', ...(own[name] ? [own[name]] : [])),
      )
      for (const envelope of rest) expect(envelope, union).toEqual(first)
    }
  })

  it('limits the native scope to four pages of distinct turn identifiers', () => {
    const validate = validatorFor('ToolScopeBody')
    const scope = {
      scopeId: 'stage',
      threadId: 'thread',
      turnIds: Array.from({ length: 200 }, (_, i) => 'turn_' + i),
    }
    expect(validate(scope)).toBe(true)
    scope.turnIds.push('next')
    expect(validate(scope)).toBe(false)
  })

  it('keeps event identities and approval links separate from bodies', () => {
    const legacy = new Set([
      'agent_message',
      'approval_requested',
      'approval_resolved',
      'turn_end',
      'notice',
    ])
    for (const name of branchesOf('DurableRecord')) {
      const def = definition(name)
      const fields = def['properties'] as Record<string, { enum?: string[] }>
      const kind = fields['kind']!.enum![0]!
      expect(fields['eventId'], name).toEqual({ $ref: 'ToolIdentifier' })
      expect((def['required'] as string[]).includes('eventId'), name).toBe(!legacy.has(kind))
      expect('callKey' in fields, name).toBe(kind === 'approval_requested')
    }
  })

  it('never change the two handshake messages', () => {
    for (const [name, frozen] of Object.entries(FROZEN_HANDSHAKE))
      expect(
        withoutDescriptions(definition(name)),
        `${name} 是握手消息：Hello 和 HelloRejected 这两条永远不能改（may never change）`,
      ).toEqual(frozen)
  })

  it('limit every string field, except the ones listed as possibly empty', () => {
    // 名单里多了不再适用的一项，这里同样会失败
    expect(unlimitedStrings().sort()).toEqual(Object.values(MAY_BE_EMPTY).flat().sort())
  })

  it('use one time pattern everywhere', () => {
    const patterns: string[] = []
    JSON.stringify(loadSchemas(), (key, value: unknown) => {
      if (key === 'pattern') patterns.push(value as string)
      return value
    })
    const timestamp = definition('Timestamp')['pattern']
    type Preview = { properties: { preview: { pattern: string } } }
    const summary = definition('ToolSummary') as Preview & {
      dependentSchemas: { preview: { then: Preview } }
    }
    expect(new Set(patterns)).toEqual(
      new Set([
        timestamp,
        (definition('ToolContentBlock')['properties'] as { text: { pattern: string } }).text
          .pattern,
        definition('Revision')['pattern'],
        definition('PositiveLong')['pattern'],
        definition('ToolIdentifier')['pattern'],
        definition('ToolPath')['pattern'],
        summary.properties.preview.pattern,
        summary.dependentSchemas.preview.then.properties.preview.pattern,
        (definition('ToolPath')['not'] as { pattern: string }).pattern,
      ]),
    )
    for (const name of branchesOf('DurableRecord')) {
      const props = definition(name)['properties'] as Record<string, { $ref?: string }>
      expect(props['at']?.$ref).toBe('Timestamp')
    }
  })

  it('list exactly the agreed error codes', () => {
    expect(enumOf('ErrorCode').sort()).toEqual(ERROR_CODES_IN_PLAN.sort())
  })
})

describe('web view 2', () => {
  it('retains integers beyond the safe number range and enforces int64 bounds', () => {
    const page = read(join(protocolDir, 'examples/HistoryPage/bigint.json'))
    const copy = JSON.parse(JSON.stringify(page))
    expect(validatorFor('HistoryPage')(copy)).toBe(true)
    expect(copy.records[0].recordId).toBe('9007199254740993')
    expect(copy.revision).toBe('9223372036854775807')
    const max = 9223372036854775807n
    for (const name of ['Revision', 'PositiveLong']) {
      const validate = validatorFor(name)
      for (const value of [null, 1, '', '-1', '+1', '1.0', '1e2', '00', '01', ' 1', '1\n', '1\0']) {
        expect(validate(value), name).toBe(false)
      }
      expect(validate('0')).toBe(name === 'Revision')
      expect(validate(String(max))).toBe(true)
      for (let place = 1n; place <= max; place *= 10n) {
        expect(validate(String(max - place))).toBe(true)
        expect(validate(String(max + place))).toBe(false)
      }
    }
  })

  it('keeps the old and new subscriptions and pushes separate', () => {
    const old = validatorFor('CenterToWeb')
    const current = validatorFor('CenterToWebV2')
    for (const name of [
      'RecordPush',
      'ApprovalPush',
      'SubscribedPush',
      'SubscribedPushV2',
      'TimelineChangedPush',
    ]) {
      const event = read(join(protocolDir, 'examples', name, 'minimal.json'))
      const legacy = !Object.hasOwn(event, 'view')
      expect(old(event), name).toBe(legacy)
      expect(current(event), name).toBe(!legacy)
    }
  })

  it('caps all pages at 200 rows after selecting visible entries', () => {
    for (const [name, sample] of [
      ['HistoryPage', 'revision-8'],
      ['SegmentPage', 'member-first'],
      ['PendingPage', 'claimed'],
      ['ChangesPage', 'same-revision'],
    ] as const) {
      const page = read(join(protocolDir, 'examples', name, sample + '.json'))
      const rows = page.records ?? page.changes
      const validate = validatorFor(name)
      while (rows.length < 200) rows.push(rows[0])
      expect(validate(page), name).toBe(true)
      rows.push(rows[0])
      expect(validate(page), name).toBe(false)
    }
  })

  it('rejects private identifiers and command data at the web boundary', () => {
    for (const field of ['ref', 'threadId', 'itemId', 'nativeId', 'command', 'output']) {
      const page = read(join(protocolDir, 'examples/SegmentPage/member-first.json'))
      const row = page.records[0]
      for (const value of [row, row.body, row.body.summary]) {
        value[field] = 'x'
        expect(validatorFor('SegmentPage')(page), field).toBe(false)
        delete value[field]
      }
    }
  })
})
