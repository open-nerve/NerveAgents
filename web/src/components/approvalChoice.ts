import type { ApprovalBody } from '@nerveagents/protocol'

// 历史记录只保留选项编号。没有唯一匹配时不能推断用户当时的决定。
export function answeredOption({ state, options }: ApprovalBody) {
  if (state.status !== 'answered' || state.optionId === undefined) return
  const matches = options.filter((option) => option.optionId === state.optionId)
  return matches.length === 1 ? matches[0] : undefined
}

// Codex ACP 2.18.0 把本回合授权和单次授权都标为 allow_once，把本会话和长期授权
// 都标为 allow_always。只有编号、类型和原始说明都吻合时才显示更具体的范围。
// 新版适配器若调整了某一项，仍用协议的类型和单独列出的原始说明，不猜有效期。
export function approvalChoice({ kind, optionId, label }: ApprovalBody['options'][number]) {
  switch (kind) {
    case 'allow_once':
      if (
        optionId === 'allow_permissions_turn' &&
        label === 'Yes, grant these permissions for this turn'
      )
        return 'allowTurn'
      if (
        optionId === 'allow_permissions_turn_strict_auto_review' &&
        label === 'Yes, grant for this turn with strict auto review'
      )
        return 'allowTurnStrict'
      break
    case 'allow_always':
      if (
        (optionId === 'allow_session' && label === 'Allow for this session') ||
        (optionId === 'allow_permissions_session' &&
          label === 'Yes, grant these permissions for this session') ||
        (optionId === 'allow_for_session' &&
          [
            'Yes, and allow this host for this conversation',
            'Yes, and allow these permissions for this session',
            "Yes, and don't ask again for this command in this session",
            "Yes, and don't ask again for these files",
          ].includes(label))
      )
        return 'allowSession'
      if (
        optionId === 'accept_execpolicy_amendment' &&
        /^Yes, and don't ask again for commands that start with `.+`$/.test(label)
      )
        return 'allowPrefix'
      if (
        /^apply_network_policy_amendment:\d+$/.test(optionId) &&
        label === 'Yes, and allow this host in the future'
      )
        return 'allowHost'
      break
    case 'reject_once':
      if (
        (optionId === 'decline' &&
          (label === 'No, continue without running it' || label === 'Deny')) ||
        (optionId === 'reject_permissions' && label === 'No, continue without permissions')
      )
        return 'decline'
      if (
        optionId === 'cancel' &&
        (label === 'No, and tell Codex what to do differently' || label === 'Cancel')
      )
        return 'cancel'
      break
    case 'reject_always':
      if (
        /^apply_network_policy_amendment:\d+$/.test(optionId) &&
        label === 'No, and block this host in the future'
      )
        return 'blockHost'
  }
  return kind
}
