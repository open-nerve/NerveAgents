import type {
  AnswerApprovalRequestV2,
  AnswerApprovalResponseV2,
  PromptRequest,
  CancelRequest,
  CommandAccepted,
  PromptResponse,
  OptionId,
  Session,
} from '@nerveagents/protocol'
import { api, ApiError } from './client.js'

export type Action =
  | { kind: 'prompt'; text: string; expectedOptions: Session['chosenOptions'] }
  | { kind: 'cancel'; turnId: string }
  | { kind: 'answer_approval'; approvalId: string; optionId: string }
  | { kind: 'set_option'; option: OptionId; value: string }

export function submit(
  id: string,
  action: Action,
  signal: AbortSignal,
  target?: { epoch: string; turnId: string | undefined },
): Promise<CommandAccepted | PromptResponse | Session | AnswerApprovalResponseV2> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ApiError('session_not_found', 404)
  const post = <T>(path: string, body: object) => {
    const url = '/sessions/' + id + '/' + path
    if (!target) return api.request<T>('POST', url, body, { idempotent: true, signal })
    // 新版审批保留本次请求编号。答复不明时读取原卡，不能自动替用户再作一次选择。
    return api.request<T>(
      'POST',
      url + '?view=2',
      { ...body, view: 2, epoch: target.epoch },
      {
        idempotent: true,
        signal,
        retry: action.kind !== 'answer_approval',
      },
    )
  }
  switch (action.kind) {
    case 'prompt':
      return post<PromptResponse>('prompt', {
        text: action.text,
        expectedOptions: action.expectedOptions,
      } satisfies PromptRequest)
    case 'cancel':
      return post<CommandAccepted>('cancel', {
        expectedTurnId: action.turnId,
      } satisfies CancelRequest)
    case 'set_option':
      return post<Session>('options', { option: action.option, value: action.value })
    case 'answer_approval': {
      const approval = action.approvalId
      // 浏览器会把只含一个或两个点的路径段连同它前面的路径折叠。
      if (!approval || approval === '.' || approval === '..') throw new ApiError('invalid_request')
      const path = 'approvals/' + encodeURIComponent(approval) + '/answer'
      if (!target) return post<CommandAccepted>(path, { optionId: action.optionId })
      if (!target.turnId) throw new ApiError('approval_not_pending')
      return post<AnswerApprovalResponseV2>(path, {
        expectedTurnId: target.turnId,
        optionId: action.optionId,
      } satisfies Omit<AnswerApprovalRequestV2, 'view' | 'epoch'>)
    }
  }
}
