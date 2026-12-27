import { spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { protocolDir } from './schemas.js'

const script = fileURLToPath(new URL('../scripts/gen.mjs', import.meta.url))

const TYPES = 'protocol/ts/src/generated.ts'
const COPIES = 'server/internal/protocol/schema'

let work: string
let root: string
let scratch: string

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'na-gen-test-'))
  root = join(work, 'root')
  scratch = join(work, 'tmp')
  mkdirSync(scratch)
  for (const source of ['schema', 'PROTOCOL_VERSION'])
    cpSync(join(protocolDir, source), join(root, 'protocol', source), { recursive: true })
})

afterEach(() => rmSync(work, { recursive: true, force: true }))

/** 脚本的系统临时目录指到 `scratch`，跑完应该是空的 */
function gen(...args: string[]) {
  const run = spawnSync(process.execPath, [script, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: scratch },
  })
  expect(readdirSync(scratch)).toEqual([])
  return { status: run.status, output: run.stdout + run.stderr }
}

/** 目录里每个文件的内容和修改时间 */
function snapshot(): Record<string, [string, number]> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name)
        return [relative(root, path), [readFileSync(path, 'utf8'), statSync(path).mtimeMs]]
      }),
  )
}

const contents = () =>
  Object.fromEntries(Object.entries(snapshot()).map(([path, [text]]) => [path, text]))

function addErrorCode() {
  const path = join(root, 'protocol/schema/errors.schema.json')
  const schema = JSON.parse(readFileSync(path, 'utf8')) as {
    $defs: { ErrorCode: { enum: string[] } }
  }
  schema.$defs.ErrorCode.enum.push('brand_new_code')
  writeFileSync(path, JSON.stringify(schema, null, 2))
}

describe('gen', { timeout: 30_000 }, () => {
  it('passes the check right after generating', () => {
    expect(gen()).toMatchObject({ status: 0 })
    expect(gen('--check')).toMatchObject({ status: 0 })
    expect(contents()[`${COPIES}/errors.schema.json`]).toBe(
      contents()['protocol/schema/errors.schema.json'],
    )
  })

  it('generates the same bytes every time, without local paths', () => {
    gen()
    const first = contents()
    gen()
    expect(contents()).toEqual(first)
    expect(first[TYPES]).not.toContain(work)
  })

  it('fails the check after a definition changes, and names the stale files', () => {
    gen()
    addErrorCode()
    const before = snapshot()

    const { status, output } = gen('--check')
    expect(status).toBe(1)
    expect(output).toContain(`stale: ${TYPES}`)
    expect(output).toContain(`stale: ${COPIES}/errors.schema.json`)
    expect(output.trim().split('\n').at(-1)).toContain('make gen')
    expect(snapshot()).toEqual(before)
  })

  it('fails the check after an output is edited by hand, and generating restores it', () => {
    gen()
    const generated = contents()
    writeFileSync(join(root, TYPES), `${generated[TYPES]}export type ByHand = string\n`)
    const before = snapshot()

    const { status, output } = gen('--check')
    expect(status).toBe(1)
    expect(output).toContain(`stale: ${TYPES}`)
    expect(snapshot()).toEqual(before)

    expect(gen()).toMatchObject({ status: 0 })
    expect(contents()).toEqual(generated)
  })

  it('lists every missing and superfluous file, and generating repairs them', () => {
    gen()
    const generated = contents()
    rmSync(join(root, TYPES))
    rmSync(join(root, COPIES, 'records.schema.json'))
    writeFileSync(join(root, COPIES, 'retired.schema.json'), '{}')
    const before = snapshot()

    const { status, output } = gen('--check')
    expect(status).toBe(1)
    expect(output).toContain(`missing: ${TYPES}`)
    expect(output).toContain(`missing: ${COPIES}/records.schema.json`)
    expect(output).toContain(`superfluous: ${COPIES}/retired.schema.json`)
    expect(snapshot()).toEqual(before)

    expect(gen()).toMatchObject({ status: 0 })
    expect(contents()).toEqual(generated)
  })
})
