import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { protocolDir } from './schemas.js'
import { safeToolPreview } from '../src/index.js'

const cases = JSON.parse(readFileSync(join(protocolDir, 'tool-preview-cases.json'), 'utf8')) as {
  allow: string[]
  block: string[]
}
it('两端对普通命令与明显敏感内容采用相同规则', () => {
  for (const text of cases.allow) expect(safeToolPreview(text), text).toBe(true)
  for (const text of cases.block) expect(safeToolPreview(text), text).toBe(false)
  expect(safeToolPreview('x\ud800')).toBe(false)
})
