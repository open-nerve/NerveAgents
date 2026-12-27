import type { ErrorCode, OptionId, SessionOptions } from '@nerveagents/protocol'

export class EdgeError extends Error {
  readonly code: ErrorCode
  readonly option?: OptionId
  /** 只在 `option_invalid` 时有：当时可选的整套 */
  readonly available?: SessionOptions

  constructor(code: ErrorCode, message: string, option?: OptionId, available?: SessionOptions) {
    super(message)
    this.name = 'EdgeError'
    this.code = code
    if (option !== undefined) this.option = option
    if (available !== undefined) this.available = available
  }
}

export const codeOf = (error: unknown): ErrorCode =>
  error instanceof EdgeError ? error.code : 'internal'
