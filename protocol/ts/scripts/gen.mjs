// 由 protocol/schema 生成两种语言要用的文件。
// 用法：node scripts/gen.mjs [--check] [--root <仓库根目录>]
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { compile } from 'json-schema-to-typescript'

const TYPES_FILE = 'protocol/ts/src/generated.ts'
const SCHEMA_COPY_DIR = 'server/internal/protocol/schema'
const GO_FILE = 'server/internal/protocol/generated.go'
const GO_JSONSCHEMA = 'github.com/atombender/go-jsonschema@v0.24.1'

/** 每一项把自己的产物写到 `out` 下面，路径和仓库里的一样 */
const GENERATORS = [typescriptTypes, goStructs, schemaCopies]

/** 整个目录都是生成物，里面多出来的文件要删掉 */
const GENERATED_DIRS = [SCHEMA_COPY_DIR]

async function readSource(root) {
  const schemaDir = join(root, 'protocol/schema')
  const files = (await readdir(schemaDir)).filter((f) => f.endsWith('.schema.json')).sort()
  const definitions = new Map()
  for (const file of files) {
    const schema = JSON.parse(await readFile(join(schemaDir, file), 'utf8'))
    for (const [name, def] of Object.entries(schema.$defs)) {
      if (definitions.has(name)) throw new Error(`duplicate definition: ${name}`)
      definitions.set(name, { file, def })
    }
  }
  const version = await readFile(join(root, 'protocol/PROTOCOL_VERSION'), 'utf8')
  return { schemaDir, files, definitions, protocolVersion: Number(version) }
}

const refName = (ref) => ref.split('/').at(-1)

function alias(name, def) {
  let members
  if (def.oneOf?.every((branch) => branch.$ref)) members = def.oneOf.map((b) => refName(b.$ref))
  else if (def.type === 'string') members = def.enum?.map((value) => `'${value}'`) ?? ['string']
  else throw new Error(`do not know how to name the type of: ${name}`)
  const comment = def.description ? `/** ${def.description} */\n` : ''
  const union =
    members.length === 1 ? ` ${members[0]}\n` : members.map((m) => `\n  | ${m}`).join('') + '\n'
  return `${comment}export type ${name} =${union}`
}

async function typescriptTypes({ schemaDir, definitions, protocolVersion }, out) {
  // 一个总定义把全部定义列为属性，让它们都被生成
  const everything = {
    type: 'object',
    properties: Object.fromEntries(
      [...definitions].map(([name, { file }]) => [name, { $ref: `${file}#/$defs/${name}` }]),
    ),
  }
  const types = await compile(everything, 'Definitions', {
    cwd: schemaDir,
    bannerComment: '',
    // 否则非空数组会变成很难用的元组
    ignoreMinAndMaxItems: true,
    style: { semi: false, singleQuote: true, printWidth: 100 },
  })

  // 总定义本身不是协议的一部分
  const root = /^export interface Definitions \{\n[\s\S]*?\n\}\n/m
  if (!root.test(types)) throw new Error('the root definition is not in the output')
  const objects = types.replace(root, '')

  // 联合类型和固定的取值范围在用到的地方被展开，名字要自己补
  const aliases = [...definitions]
    .filter(([, { def }]) => def.type !== 'object')
    .map(([name, { def }]) => alias(name, def))

  const codes = definitions.get('ErrorCode').def.enum
  const text = [
    '// 由 make gen 生成，不要手改。\n',
    `export const PROTOCOL_VERSION = ${protocolVersion}\n`,
    `export const ERROR_CODES: readonly ErrorCode[] = [\n${codes.map((c) => `  '${c}',\n`).join('')}]\n`,
    objects,
    ...aliases,
  ].join('\n')

  const absent = [...definitions.keys()].filter(
    (name) => !new RegExp(`^export (interface|type) ${name}\\b`, 'm').test(text),
  )
  if (absent.length > 0) throw new Error(`no type was generated for: ${absent.join(', ')}`)

  await mkdir(join(out, dirname(TYPES_FILE)), { recursive: true })
  await writeFile(join(out, TYPES_FILE), text)
}

const isUnion = (def) => def.oneOf?.every((branch) => branch.$ref) ?? false

/**
 * go-jsonschema 会把"可以为空""多种之一"生成成 `interface{}`，先改写成它认得的写法。
 * 返回的是副本，原定义不动
 */
function forGo(node, unions) {
  if (Array.isArray(node)) return node.map((item) => forGo(item, unions))
  if (node === null || typeof node !== 'object') return node

  const goType = (type, ...imports) => ({
    ...(node.description && { description: node.description }),
    goJSONSchema: { type, ...(imports.length > 0 && { imports }) },
  })
  // 联合类型由 unions.go 里手写的同名类型承接
  if (node.$ref && unions.has(refName(node.$ref))) return goType(refName(node.$ref))
  // 可以为空的对象
  const [object, empty] = node.oneOf ?? []
  if (object?.$ref && empty?.type === 'null') return goType(`*${refName(object.$ref)}`)
  // 可以为空的基本类型。交给工具的话，每一处都会多出一个指针类型的名字
  if (Array.isArray(node.type) && node.type.includes('null')) {
    const [type] = node.type.filter((t) => t !== 'null')
    if (type !== 'string') throw new Error(`no Go type for a nullable ${type}`)
    return goType('*string')
  }
  // 没有写明字段的对象，原样保留
  if (node.type === 'object' && !node.properties) return goType('json.RawMessage', 'encoding/json')

  // if/then/else 只约束取值，由校验负责
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key]) => !['if', 'then', 'else'].includes(key))
      .map(([key, value]) => [key, forGo(value, unions)]),
  )
}

async function goStructs({ schemaDir, files, definitions }, out) {
  const unions = new Set([...definitions].filter(([, d]) => isUnion(d.def)).map(([name]) => name))
  // 指令的完整形式也不生成：参数按 `kind` 另解，外层是手写的 `Command`
  const commands = definitions.get('Command').def.oneOf.map((b) => refName(b.$ref))
  const omitted = new Set([...unions, ...commands])

  const work = await mkdtemp(join(tmpdir(), 'nerveagents-gen-go-'))
  try {
    for (const file of files) {
      const schema = JSON.parse(await readFile(join(schemaDir, file), 'utf8'))
      const kept = Object.entries(schema.$defs).filter(([name]) => !omitted.has(name))
      schema.$defs = Object.fromEntries(kept.map(([name, def]) => [name, forGo(def, unions)]))
      await writeFile(join(work, file), JSON.stringify(schema))
    }
    await mkdir(join(out, dirname(GO_FILE)), { recursive: true })
    const flags = ['-p', 'protocol', '--only-models', '--tags', 'json']
    const initialisms = ['ID', 'IDs', 'OS', 'OK'].flatMap((word) => ['--capitalization', word])
    // 版本写在包路径上，不进 go.mod。失败时工具的输出带在错误里
    await promisify(execFile)(
      'go',
      ['run', GO_JSONSCHEMA, ...flags, ...initialisms, '-o', join(out, GO_FILE)].concat(
        files.map((file) => join(work, file)),
      ),
      { cwd: fileURLToPath(new URL('../../../server', import.meta.url)) },
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  const go = await readFile(join(out, GO_FILE), 'utf8')
  // 出现这两样，说明有定义没能生成出确定的类型
  const vague = go.match(/interface\s*\{\}|^type \w+_\d+\b/gm)
  if (vague) throw new Error(`unusable Go types: ${[...new Set(vague)].join(', ')}`)
}

// Go 只能把自己模块里的文件编进程序
async function schemaCopies({ schemaDir, files }, out) {
  await mkdir(join(out, SCHEMA_COPY_DIR), { recursive: true })
  for (const file of [...files, 'tool-preview-block.json'])
    await cp(join(schemaDir, file), join(out, SCHEMA_COPY_DIR, file))
}

/** 目录下的全部文件，相对 `base` 的路径，顺序固定；目录不存在就是没有文件 */
async function filesUnder(base, dir = '') {
  let entries
  try {
    entries = await readdir(join(base, dir), { recursive: true, withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(base, join(entry.parentPath, entry.name)))
    .sort()
}

async function differences(staging, root) {
  const found = []
  const expected = await filesUnder(staging)
  for (const path of expected) {
    const want = await readFile(join(staging, path))
    const have = await readFile(join(root, path)).catch((error) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (have === null) found.push({ kind: 'missing', path })
    else if (!have.equals(want)) found.push({ kind: 'stale', path })
  }
  for (const dir of GENERATED_DIRS)
    for (const path of await filesUnder(root, dir))
      if (!expected.includes(path)) found.push({ kind: 'superfluous', path })
  return found
}

const { values } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    root: { type: 'string', default: fileURLToPath(new URL('../../..', import.meta.url)) },
  },
})
const root = resolve(values.root)
const staging = await mkdtemp(join(tmpdir(), 'nerveagents-gen-'))
try {
  const source = await readSource(root)
  for (const generate of GENERATORS) await generate(source, staging)
  const found = await differences(staging, root)

  if (!values.check) {
    for (const { kind, path } of found) {
      if (kind === 'superfluous') await rm(join(root, path))
      else {
        await mkdir(join(root, dirname(path)), { recursive: true })
        await cp(join(staging, path), join(root, path))
      }
    }
  } else if (found.length > 0) {
    for (const { kind, path } of found) process.stderr.write(`${kind}: ${path}\n`)
    process.stderr.write('Generated files are out of date. Run `make gen` and commit the result.\n')
    process.exitCode = 1
  }
} finally {
  await rm(staging, { recursive: true, force: true })
}
