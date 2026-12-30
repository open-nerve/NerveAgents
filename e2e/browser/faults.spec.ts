import { test } from '@playwright/test'
import { journey } from './journey.js'

for (const path of ['', '/space/demo']) {
  test(`在 ${path || '/'} 重复投递指令，审批时掉线，入库后丢失确认`, async () => {
    await journey(path, 'lost-ack')
  })
}
