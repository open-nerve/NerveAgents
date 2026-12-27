// 解析并检查边缘和中心之间的消息。网页不引用这里
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js'
import edgeMessages from '../../schema/edge-messages.schema.json' with { type: 'json' }
import errors from '../../schema/errors.schema.json' with { type: 'json' }
import options from '../../schema/options.schema.json' with { type: 'json' }
import records from '../../schema/records.schema.json' with { type: 'json' }
import type { CenterToEdge, EdgeToCenter } from './generated.js'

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

interface Definition {
  oneOf?: { $ref: string }[]
  properties?: Record<string, { enum?: string[] }>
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

/** 联合类型里的全部消息，里层的联合类型（`Command`）也展开 */
function messagesOf(union: string): { ref: string; type: string; kind: string | undefined }[] {
  const { def, ref } = definitions.get(union)!
  if (def.oneOf) return def.oneOf.flatMap((b) => messagesOf(b.$ref.split('/').at(-1)!))
  const fixed = (field: string) => def.properties?.[field]?.enum?.[0]
  return [{ ref, type: fixed('type')!, kind: fixed('kind') }]
}

/** 先按 `type`，同一个 `type` 有多种时（`command`）再按 `kind`，找到唯一的那个定义 */
function parser<T>(union: string): (raw: string) => T {
  const byType = new Map<string, Map<string | undefined, string>>()
  for (const { ref, type, kind } of messagesOf(union)) {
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
      const { instancePath, keyword } = closest(validate.errors!)
      throw new ProtocolError('invalid_message', instancePath, keyword)
    }
    return value as T
  }
}

/**
 * 里层的联合类型不匹配时，每个成员都会报一条。走得最深的那一条来自最接近的成员，
 * 例如 `kind` 对得上、只是正文有错的那种记录
 */
function closest(found: ErrorObject[]): ErrorObject {
  const depth = (error: ErrorObject) => error.instancePath.split('/').length
  return found.reduce((best, error) => (depth(error) > depth(best) ? error : best))
}

export const parseEdgeToCenter = parser<EdgeToCenter>('EdgeToCenter')
export const parseCenterToEdge = parser<CenterToEdge>('CenterToEdge')
