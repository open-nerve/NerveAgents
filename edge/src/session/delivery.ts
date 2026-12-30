import type { DriverEvent, DriverSession } from '../driver/types.js'

/** prompt 已交出，持久回执尚未完成。不能等待写盘而在驱动中无限堆积消息。 */
export class Delivery {
  readonly events: DriverEvent[] = []
  private bytes = 0
  overflow = false
  cancelled = false
  constructor(
    readonly driver: DriverSession,
    readonly executionId: string,
  ) {}
  cancel() {
    if (this.cancelled) return
    this.cancelled = true
    this.driver.cancel()
  }
  enqueue(event: DriverEvent) {
    if (!this.overflow) {
      this.bytes += Buffer.byteLength(JSON.stringify(event))
      if (this.events.length < 256 && this.bytes <= 2 * 1024 * 1024) {
        this.events.push(structuredClone(event))
        return
      }
      this.overflow = true
      this.cancel()
    }
    if (event.type === 'turn_end' && this.events.at(-1)?.type !== 'turn_end')
      this.events.push(structuredClone(event))
  }
}
