// 解析并检查边缘和中心之间的消息。网页不引用这里
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js'
import edgeMessages from '../../schema/edge-messages.schema.json' with { type: 'json' }
import errors from '../../schema/errors.schema.json' with { type: 'json' }
import options from '../../schema/options.schema.json' with { type: 'json' }
import records from '../../schema/records.schema.json' with { type: 'json' }
import type { CenterToEdge, DurableRecord, EdgeToCenter, EnrollResponse } from './generated.js'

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
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      // 原来的报错里带着原文，不能往外传
      throw new ProtocolError('invalid_json')
    }
    const { type, kind } = (value ?? {}) as { type?: unknown; kind?: unknown }
    const byKind = typeof type === 'string' ? byType.get(type) : undefined
    if (!byKind) throw new ProtocolError('unknown_type')
    // 不分 `kind` 的消息只有一项，键是 undefined
    const ref = byKind.get(byKind.has(undefined) ? undefined : (kind as string))
    if (!ref) throw new ProtocolError('invalid_message', '/kind', 'enum')

    const validate = ajv.getSchema(ref)!
    if (!validate(value)) {
      // 能否通过只看上面这一次校验，下面只决定报哪个位置
      const fault = faultInUnionField(ref, value as object) ?? firstFault(validate.errors!)
      throw new ProtocolError('invalid_message', fault.at, fault.keyword)
    }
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
  // ajv 第一次取用时编译，之后用缓存的
  return ajv.getSchema(`${records.$id}#/$defs/DurableRecord`)!(value) as boolean
}

export function isEnrollResponse(value: unknown): value is EnrollResponse {
  return ajv.getSchema(`${edgeMessages.$id}#/$defs/EnrollResponse`)!(value) as boolean
}
