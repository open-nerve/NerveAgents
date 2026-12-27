import type { ErrorCode, OptionId } from '@nerveagents/protocol'

export class EdgeError extends Error {
  readonly code: ErrorCode
  readonly option?: OptionId

  constructor(code: ErrorCode, message: string, option?: OptionId) {
    super(message)
    this.name = 'EdgeError'
    this.code = code
    if (option !== undefined) this.option = option
  }
}
