import { test } from '@playwright/test'
import { journey } from './journey.js'

for (const path of ['', '/space/demo']) {
  test(`在 ${path || '/'} 接入、换设备审批，断网后补齐记录，停机仍可读`, async () => {
    await journey(path, 'offline')
  })
}
