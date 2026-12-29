import { expect, it } from 'vitest'
import { flatKeys } from './keys.js'
import { resources } from './resources.js'

const {
  zh: { translation: zh },
  en: { translation: en },
} = resources

it('flattens nested keys in sorted order', () => {
  expect(flatKeys({ b: { y: '1', x: '2' }, a: '3' })).toEqual(['a', 'b.x', 'b.y'])
})

it('zh and en have exactly the same keys', () => {
  // 重点检查 4
  expect(flatKeys(en)).toEqual(flatKeys(zh))
})

it('no translation is empty', () => {
  for (const dict of [zh, en]) {
    for (const key of flatKeys(dict)) {
      const value = key
        .split('.')
        .reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], dict)
      expect(value, key).toMatch(/\S/)
    }
  }
})
