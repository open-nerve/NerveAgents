import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['sync/**/*.test.ts'],
    environment: 'node',
    globalSetup: 'helpers/run.ts',
    // 三个文件各两个：最多同时有六套程序
    sequence: { concurrent: true },
    maxConcurrency: 2,
    maxWorkers: 3,
    // 每一步等待都有自己的期限，这个只防死循环
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
})
