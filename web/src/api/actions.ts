import type {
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
): Promise<CommandAccepted | PromptResponse | Session> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ApiError('session_not_found', 404)
  const post = <T>(path: string, body?: unknown) =>
    api.request<T>('POST', '/sessions/' + id + '/' + path, body, { idempotent: true, signal })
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
      return post<CommandAccepted>('approvals/' + encodeURIComponent(approval) + '/answer', {
        optionId: action.optionId,
      })
    }
  }
}
