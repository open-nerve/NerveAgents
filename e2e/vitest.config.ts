import { defineConfig } from 'vitest/config'

const random = process.env['NA_SYNC_ROUNDS'] !== undefined
const file = 'sync/random.test.ts'

export default defineConfig({
  test: {
    include: random ? [file] : ['sync/**/*.test.ts'],
    exclude: random ? [] : [file],
    environment: 'node',
    globalSetup: 'helpers/run.ts',
    // 普通测试三个文件各两个，随机测试一个文件六轮
    sequence: { concurrent: true },
    maxConcurrency: random ? 6 : 2,
    maxWorkers: 3,
    // 每一步等待都有自己的期限，这个只防死循环
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
})
