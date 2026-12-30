// 解析并检查边缘和中心之间的消息。网页不引用这里
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js'
import edgeMessages from '../../schema/edge-messages.schema.json' with { type: 'json' }
import errors from '../../schema/errors.schema.json' with { type: 'json' }
import options from '../../schema/options.schema.json' with { type: 'json' }
import records from '../../schema/records.schema.json' with { type: 'json' }
import type {
  CenterToEdge,
  DurableRecord,
  EdgeToCenter,
  EnrollResponse,
  RecordsAck,
} from './generated.js'

export type ProtocolErrorReason = 'invalid_json' | 'unknown_type' | 'invalid_message'

/** 说明里只有原因、位置和校验规则的名字，不带消息里的任何内容 */
export class ProtocolError extends Error {
  override readonly name = 'ProtocolError'
  readonly reason: ProtocolErrorReason
  /** 出错位置的 JSON Pointer，只在 `invalid_message` 时有 */
  readonly at?: string

  constructor(reason: ProtocolErrorReason, at?: string, keyword?: string) {
    super(at === undefined ? reason : `${reason} at ${at || '/'}: ${keyword}`)
    this.reason = reason
    if (at !== undefined) this.at = at
  }
}

interface Property {
  $ref?: string
  items?: { $ref?: string }
  enum?: string[]
}

interface Definition {
  oneOf?: { $ref: string }[]
  properties?: Record<string, Property>
}

const schemas: { $id: string; $defs: object }[] = [edgeMessages, errors, options, records]
const ajv = new Ajv2020({ strict: true, schemas })

const definitions = new Map(
  schemas.flatMap((schema) =>
    Object.entries(schema.$defs as Record<string, Definition>).map(
      ([name, def]) => [name, { def, ref: `${schema.$id}#/$defs/${name}` }] as const,
    ),
  ),
)

const refName = (ref: string) => ref.split('/').at(-1)!

const MAX_FRAME_BYTES = 4 * 1024 * 1024
const MAX_LIST_ITEMS = 10_000

/** 对整帧合计，未知字段也算。使用栈，避免嵌套太深时抛出未处理的异常。 */
function tooManyItems(value: unknown): boolean {
  let total = 0
  const stack = [value]
  while (stack.length) {
    const current = stack.pop()
    if (!current || typeof current !== 'object') continue
    if (Array.isArray(current)) {
      total += current.length
      if (total > MAX_LIST_ITEMS) return true
    }
    for (const child of Object.values(current)) {
      if (child && typeof child === 'object') stack.push(child)
    }
  }
  return false
}

// 仅在可清理的文字里去掉空字符。位置只拼定义里已有的名字，不能带出未知字段。
const textFields = new Set([
  'text',
  'message',
  'title',
  'label',
  'description',
  'name',
  'toolKind',
  'notes',
  'command',
  'otherInput',
  'oldText',
  'newText',
])
const declaredNames = new Set(
  Array.from(definitions.values()).flatMap(({ def }) => Object.keys(def.properties ?? {})),
)

// 只修改解析得到的副本。握手可能携带任意深度的新字段，不能用递归或 JSON.parse 的 reviver 遍历。
function cleanText(value: unknown, root?: Definition): Fault | undefined {
  const stack = [{ parent: { value } as Record<string, unknown>, key: 'value', field: '', at: '' }]
  while (stack.length) {
    const { parent, key, field, at } = stack.pop()!
    const current = parent[key]
    if (typeof current === 'string' && current.includes('\0')) {
      if (!textFields.has(field)) return { at, keyword: 'nul' }
      parent[key] = current.replaceAll('\0', '')
    }
    if (!current || typeof current !== 'object') continue
    const list = Array.isArray(current)
    const keys = Object.keys(current)
    if (!list) keys.sort()
    // 逆序入栈，与 Go 一样按字段名和数组下标报告第一处错误。
    for (const child of keys.reverse()) {
      if (!list && !declaredNames.has(child)) continue
      if (!at && root?.properties && !Object.hasOwn(root.properties, child)) continue
      stack.push({
        parent: current as Record<string, unknown>,
        key: child,
        field: list ? field : child,
        at: `${at}/${child}`,
      })
    }
  }
}

function toolPathFault(item: DurableRecord): string | undefined {
  if (item.kind !== 'tool_call' && item.kind !== 'tool_update') return
  const path = item.body.summary.path ?? ''
  // Go 把孤立代理项解码成替换字符，路径的 pattern 会拒绝它。
  if (/[\ud800-\udfff]/u.test(path)) return 'pattern'
  if (Buffer.byteLength(path) > 512) return 'bytes'
}

function requireSchema(ref: string, value: unknown) {
  const validate = ajv.getSchema(ref)!
  if (validate(value)) return
  const fault = faultInUnionField(ref, value as object) ?? firstFault(validate.errors!)
  throw new ProtocolError('invalid_message', fault.at, fault.keyword)
}

const unsignedFields = new Set([
  'seq',
  'ackedSeq',
  'confirmedSeq',
  'lastSeq',
  'fileCount',
  'format',
  'bindingVersion',
  'remainingMs',
  'durationMs',
])

function checkIntegerSyntax(ref: string, raw: string) {
  // 先确认是结构封闭、深度有限的消息，再用 Node 22 的 source 核对数字原文。
  // 跳过没有小数、指数和负零的帧，时间戳的小数部分不会触发二次解析。
  if (!/(?:\d[.eE][+-]?\d+|-0)\s*[,}]/.test(raw)) return
  const parsed = JSON.parse(raw, (key, value: unknown, ctx?: { source?: string }) =>
    typeof value === 'number' &&
    ((unsignedFields.has(key) && !/^\d+$/.test(ctx!.source!)) ||
      (key === 'exitCode' && !/^-?\d+$/.test(ctx!.source!)))
      ? NaN
      : value,
  )
  // 由原有规则定位写法非法的字段，正文里的数字和被同名字段覆盖的值不参与。
  requireSchema(ref, parsed)
}

function checkAck(ack: RecordsAck) {
  let previous = 0
  for (const [i, { seq }] of (ack.rejected ?? []).entries()) {
    if (seq <= previous || seq > ack.ackedSeq)
      throw new ProtocolError('invalid_message', `/rejected/${i}/seq`, 'order')
    previous = seq
  }
}

/** 联合类型里的全部成员和它们固定的 `type`、`kind`，里层的联合类型（`Command`）也展开 */
function membersOf(union: string): { ref: string; type?: string; kind?: string }[] {
  const { def, ref } = definitions.get(union)!
  if (def.oneOf) return def.oneOf.flatMap((b) => membersOf(refName(b.$ref)))
  const type = def.properties?.['type']?.enum?.[0]
  const kind = def.properties?.['kind']?.enum?.[0]
  return [{ ref, ...(type && { type }), ...(kind && { kind }) }]
}

/** 先按 `type`，同一个 `type` 有多种时（`command`）再按 `kind`，找到唯一的那个定义 */
function parser<T>(union: string): (raw: string) => T {
  const byType = new Map<string | undefined, Map<string | undefined, string>>()
  for (const { ref, type, kind } of membersOf(union)) {
    const byKind = byType.get(type) ?? new Map<string | undefined, string>()
    byType.set(type, byKind.set(kind, ref))
  }

  return (raw) => {
    if (Buffer.byteLength(raw) > MAX_FRAME_BYTES)
      throw new ProtocolError('invalid_message', '', 'bytes')
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      // 原来的报错里带着原文，不能往外传
      throw new ProtocolError('invalid_json')
    }
    if (tooManyItems(value)) throw new ProtocolError('invalid_message', '', 'items')
    const { type, kind } = (value ?? {}) as { type?: unknown; kind?: unknown }
    const byKind = typeof type === 'string' ? byType.get(type) : undefined
    if (!byKind) throw new ProtocolError('unknown_type')
    // 不分 `kind` 的消息只有一项，键是 undefined
    const ref = byKind.get(byKind.has(undefined) ? undefined : (kind as string))
    if (!ref) throw new ProtocolError('invalid_message', '/kind', 'enum')

    if (type === 'tool_detail_result' && Buffer.byteLength(raw) > 256 * 1024)
      throw new ProtocolError('invalid_message', '', 'bytes')
    // 调用详情中的控制字符由读取方转成可见文本，不能在解析时悄悄删除。
    if (type !== 'tool_detail_result' && raw.includes('\\u0000')) {
      const fault = cleanText(value, definitions.get(refName(ref))!.def)
      if (fault) throw new ProtocolError('invalid_message', fault.at, fault.keyword)
    }
    requireSchema(ref, value)
    const message = value as EdgeToCenter | CenterToEdge
    if (
      message.type === 'records' ||
      message.type === 'records_ack' ||
      message.type === 'machine_status' ||
      message.type === 'tool_detail_read' ||
      message.type === 'tool_detail_result' ||
      message.type === 'tool_detail_cancel' ||
      (message.type === 'command' && message.kind === 'prompt')
    ) {
      checkIntegerSyntax(ref, raw)
    }
    if (message.type === 'records') {
      if (
        message.confirmedSeq !== undefined &&
        message.confirmedSeq + 1 !== message.records[0]?.seq
      )
        throw new ProtocolError('invalid_message', '/confirmedSeq', 'order')
      for (const [i, item] of message.records.entries()) {
        const fault = toolPathFault(item)
        if (fault)
          throw new ProtocolError('invalid_message', `/records/${i}/body/summary/path`, fault)
      }
    }
    if (message.type === 'tool_detail_read') {
      if (message.ref.bindingVersion !== message.bindingVersion)
        throw new ProtocolError('invalid_message', '/bindingVersion', 'binding')
      if (
        message.ref.state !== 'confirmed' &&
        !(message.phase === 'runtime' && message.ref.state === 'pending')
      )
        throw new ProtocolError('invalid_message', '/ref/state', 'phase')
    }
    if (message.type === 'records_ack') checkAck(message)
    return value as T
  }
}

interface Fault {
  at: string
  keyword: string
}

function firstFault([error]: ErrorObject[]): Fault {
  return { at: error!.instancePath, keyword: error!.keyword }
}

/**
 * 整条消息一起校验时，联合类型的每个成员都会报错，分不清该看哪一个。
 * 所以取值是联合类型的字段（`records[]`、`event`）单独判断：每一项只按它的 `kind` 指定的成员校验
 */
function faultInUnionField(ref: string, message: object): Fault | undefined {
  const { def } = definitions.get(refName(ref))!
  for (const [field, property] of Object.entries(def.properties ?? {})) {
    const value = (message as Record<string, unknown>)[field]
    const single = property.$ref
    const each = property.items?.$ref
    const union = single ?? each
    if (value === undefined || !union || !definitions.get(refName(union))!.def.oneOf) continue

    let items: [string, unknown][] = []
    if (single) items = [[`/${field}`, value]]
    else if (Array.isArray(value)) items = value.map((item, i) => [`/${field}/${i}`, item])

    for (const [at, item] of items) {
      const fault = faultInItem(refName(union), at, item)
      if (fault) return fault
    }
  }
  return undefined
}

function faultInItem(union: string, at: string, item: unknown): Fault | undefined {
  if (typeof item !== 'object' || item === null || Array.isArray(item))
    return { at, keyword: 'type' }
  const { kind } = item as { kind?: unknown }
  const member = membersOf(union).find((m) => m.kind === kind && kind !== undefined)
  if (!member) return { at: `${at}/kind`, keyword: 'enum' }
  const validate = ajv.getSchema(member.ref)!
  if (validate(item)) return undefined
  const fault = firstFault(validate.errors!)
  return { at: at + fault.at, keyword: fault.keyword }
}

export const parseEdgeToCenter = parser<EdgeToCenter>('EdgeToCenter')
export const parseCenterToEdge = parser<CenterToEdge>('CenterToEdge')

/** 检查单独一条记录，比如从边缘的暂存文件里读回来的 */
export function isDurableRecord(value: unknown): value is DurableRecord {
  const validate = ajv.getSchema(
    `${records.$id}#/$defs/DurableRecord`,
  ) as ValidateFunction<DurableRecord>
  if (tooManyItems(value) || !validate(value) || toolPathFault(value)) return false
  const raw = JSON.stringify(value)
  if (Buffer.byteLength(raw) > MAX_FRAME_BYTES) return false
  if (!raw.includes('\\u0000')) return true
  const copy: unknown = JSON.parse(raw)
  return !cleanText(copy) && validate(copy)
}

export function isEnrollResponse(value: unknown): value is EnrollResponse {
  return (
    (ajv.getSchema(`${edgeMessages.$id}#/$defs/EnrollResponse`)!(value) as boolean) &&
    !cleanText(value)
  )
}
