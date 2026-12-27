// 由 protocol/schema 生成两种语言要用的文件。
// 用法：node scripts/gen.mjs [--check] [--root <仓库根目录>]
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { compile } from 'json-schema-to-typescript'

const TYPES_FILE = 'protocol/ts/src/generated.ts'
const SCHEMA_COPY_DIR = 'server/internal/protocol/schema'

/** 每一项把自己的产物写到 `out` 下面，路径和仓库里的一样 */
const GENERATORS = [typescriptTypes, schemaCopies]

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

// Go 只能把自己模块里的文件编进程序
async function schemaCopies({ schemaDir, files }, out) {
  await mkdir(join(out, SCHEMA_COPY_DIR), { recursive: true })
  for (const file of files) await cp(join(schemaDir, file), join(out, SCHEMA_COPY_DIR, file))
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
