import type { ApprovalBody } from '@nerveagents/protocol'

// 历史记录只保留选项编号。没有唯一匹配时不能推断用户当时的决定。
export function answeredOption({ state, options }: ApprovalBody) {
  if (state.status !== 'answered' || state.optionId === undefined) return
  const matches = options.filter((option) => option.optionId === state.optionId)
  return matches.length === 1 ? matches[0] : undefined
}
