import { EdgeError } from '../errors.js'

/** 先存后取的队列，只给一个消费者。end() 之后，已经排进来的照样能取到 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private ended = false
  private taken = false
  private wake: (() => void) | undefined

  push(item: T): void {
    if (this.ended) return
    this.items.push(item)
    this.wake?.()
  }

  end(): void {
    this.ended = true
    this.wake?.()
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.taken) throw new EdgeError('internal', 'events already have a consumer')
    this.taken = true
    return this.drain()
  }

  private async *drain(): AsyncGenerator<T> {
    for (;;) {
      const item = this.items.shift()
      if (item !== undefined) yield item
      else if (this.ended) return
      else await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }
}
