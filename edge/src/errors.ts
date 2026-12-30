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

/** 派活已经尝试，能认回原生会话，但无法证明送达。编号不进错误文字或公开错误对象。 */
export class PromptDeliveryUnknown extends EdgeError {
  readonly #nativeSessionId: string

  constructor(nativeSessionId: string) {
    super('command_result_unknown', 'prompt delivery is uncertain')
    this.#nativeSessionId = nativeSessionId
  }

  get nativeSessionId(): string {
    return this.#nativeSessionId
  }
}

export const codeOf = (error: unknown): ErrorCode =>
  error instanceof EdgeError ? error.code : 'internal'
