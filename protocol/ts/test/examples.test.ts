import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  branchesOf,
  definitionNames,
  enumOf,
  isClosed,
  isObject,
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

  it('list exactly the agreed error codes', () => {
    expect(enumOf('ErrorCode').sort()).toEqual(ERROR_CODES_IN_PLAN.sort())
  })
})
