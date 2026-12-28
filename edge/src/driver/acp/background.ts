// 问一句就用完的适配器，在后台收拾
import type { Logger } from '../../log.js'

/** 收拾一个适配器要 2 秒以上，先把结果给出去。停止之前要等 `finished` */
export class Background {
  private readonly running = new Set<Promise<void>>()

  constructor(
    private readonly agent: string,
    private readonly log: Logger | undefined,
  ) {}

  /** 做完之前算在 `finished` 里。结果和错误照样交给调用者 */
  async track<T>(work: Promise<T>): Promise<T> {
    const done = work.then(
      () => {},
      () => {},
    )
    this.running.add(done)
    try {
      return await work
    } finally {
      this.running.delete(done)
    }
  }

  /** 不用等的收拾。出了错没有人接，记进日志 */
  cleanUp(work: Promise<void>): void {
    const logged = work.catch((error: unknown) => {
      const reason = error instanceof Error && 'code' in error ? String(error.code) : 'unknown'
      this.log?.warn('adapter cleanup failed', { agent: this.agent, reason })
    })
    void this.track(logged)
  }

  /** 返回时一件都不剩。等的时候又多出来的也等 */
  async finished(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running)
  }
}
