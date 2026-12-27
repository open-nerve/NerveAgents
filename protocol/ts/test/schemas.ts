import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js'

export const protocolDir = fileURLToPath(new URL('../..', import.meta.url))

interface Definition {
  type?: unknown
  additionalProperties?: unknown
  enum?: string[]
  oneOf?: { $ref?: string }[]
}

interface Schema {
  $id: string
  $defs: Record<string, Definition>
}

function readSchemas(): Record<string, Schema> {
  const dir = join(protocolDir, 'schema')
  return Object.fromEntries(
    readdirSync(dir)
      .filter((file) => file.endsWith('.schema.json'))
      .sort()
      .map((file) => [file, JSON.parse(readFileSync(join(dir, file), 'utf8')) as Schema]),
  )
}

const schemas = readSchemas()
const entries = Object.values(schemas).flatMap((schema) =>
  Object.entries(schema.$defs).map(([name, def]) => ({
    name,
    def,
    ref: `${schema.$id}#/$defs/${name}`,
  })),
)
const ajv = new Ajv2020({ strict: true, schemas: Object.values(schemas) })

function entry(name: string) {
  const found = entries.find((e) => e.name === name)
  if (!found) throw new Error(`unknown definition: ${name}`)
  return found
}

export function loadSchemas(): Record<string, object> {
  return schemas
}

export function definitionNames(): string[] {
  return entries.map((e) => e.name)
}

/** 联合类型：只由若干个 `$ref` 组成的 `oneOf` */
export function unionNames(): string[] {
  return entries.filter((e) => e.def.oneOf?.every((branch) => branch.$ref)).map((e) => e.name)
}

/** 联合类型直接列出的成员；成员本身可能还是联合类型 */
export function branchesOf(union: string): string[] {
  return (entry(union).def.oneOf ?? []).map((branch) => branch.$ref!.split('/').at(-1)!)
}

export function validatorFor(name: string): ValidateFunction {
  return ajv.getSchema(entry(name).ref)!
}

/** 定义本身，`$ref` 只留定义名，方便跨文件比较 */
export function definition(name: string): Record<string, unknown> {
  return JSON.parse(JSON.stringify(entry(name).def), (key, value: unknown) =>
    key === '$ref' ? (value as string).split('/').at(-1) : value,
  ) as Record<string, unknown>
}

export function isObject(name: string): boolean {
  return entry(name).def.type === 'object'
}

export function isClosed(name: string): boolean {
  return entry(name).def.additionalProperties === false
}

export function enumOf(name: string): string[] {
  return [...(entry(name).def.enum ?? [])]
}

/** 联合类型里套着联合类型时（`CenterToEdge` 里的 `Command`），一直展开到具体的消息 */
export function leavesOf(union: string): string[] {
  const unions = unionNames()
  return branchesOf(union).flatMap((b) => (unions.includes(b) ? leavesOf(b) : [b]))
}

/** `examples/<定义名>/<文件名>.json` 的原文；参数不带 `.json` */
export function example(name: string): string {
  return readFileSync(join(protocolDir, 'examples', `${name}.json`), 'utf8')
}

/** 联合类型里所有消息的合法示例：`[显示名, 原文]` */
export function messages(union: string): [string, string][] {
  return leavesOf(union).flatMap((def) =>
    readdirSync(join(protocolDir, 'examples', def)).map((file): [string, string] => {
      const name = `${def}/${file.replace(/\.json$/, '')}`
      return [name, example(name)]
    }),
  )
}
