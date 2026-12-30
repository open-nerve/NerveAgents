import { defineConfig } from '@playwright/test'

// 登录和安装窗口有敏感信息，失败时也不保留页面快照。
process.env['PLAYWRIGHT_NO_COPY_PROMPT'] = '1'

export default defineConfig({
  testDir: './browser',
  globalSetup: './browser/setup.ts',
  outputDir: './dist/browser-results',
  preserveOutput: 'never',
  reporter: 'list',
  workers: 1,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  use: {
    actionTimeout: 20_000,
    navigationTimeout: 20_000,
  },
})
