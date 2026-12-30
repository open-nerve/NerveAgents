// 用当前标签页的登录和原卡片做负向验证。只带回定位信息和状态码，不传出标题、正文或请求头。
import { isDeepStrictEqual } from 'node:util'
import { expect, type Page } from '@playwright/test'
import type {
  HistoryPage,
  PendingPage,
  SegmentPage,
  AnswerApprovalRequestV2,
} from '@nerveagents/protocol'

export function probe(page: Page, session: string) {
  return page.evaluate(async (id) => {
    const api = 'api/sessions/' + id
    async function read<T>(path: string): Promise<T> {
      const options = {
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
      } as const
      const response = await fetch(api + path, options)
      if (response.status !== 200) throw new Error('Cannot read current fixture state')
      return response.json() as Promise<T>
    }
    const history = await read<HistoryPage>('/records?view=2')
    const { epoch, view } = history
    const before = history.page.last
    const segment = history.records.find((r) => r.kind === 'segment')
    if (!epoch || !before || !segment || view !== 2)
      throw new Error('Missing expected history window')
    const query = '?view=2&epoch=' + encodeURIComponent(epoch)
    const pending = await read<PendingPage>('/approvals/pending' + query)
    const card = pending.records[0]
    const optionId = card?.body.options.find((o) => o.kind === 'allow_once')?.optionId
    const calls = await read<SegmentPage>('/segments/' + segment.recordId + '/records' + query)
    const call = calls.records.find((row) => row.kind === 'tool_call')
    if (
      !card ||
      !optionId ||
      pending.records.length !== 1 ||
      card.body.state.status !== 'pending' ||
      !call ||
      call.body.availability !== 'available' ||
      calls.epoch !== epoch ||
      pending.epoch !== epoch
    )
      throw new Error('Expected one pending approval and a readable earlier tool')
    return {
      epoch,
      before,
      callKey: call.body.callKey,
      turn: card.turnId,
      approval: card.body.approvalId,
      recordId: card.recordId,
      optionId,
    }
  }, session)
}

type Probe = Awaited<ReturnType<typeof probe>>
export async function checkPreviousEpoch(page: Page, session: string, previous: Probe) {
  const now = await probe(page, session)
  expect(now.epoch !== previous.epoch).toBe(true)
  // 同一组引用、行号、待审批和位置保持有效。只改数据代号才应导致拒绝。
  expect(isDeepStrictEqual(now, { ...previous, epoch: now.epoch })).toBe(true)
  const result = await page.evaluate(
    async ({ session, previous, epoch }) => {
      const api = 'api/sessions/' + session
      const position = (value: string) =>
        '/records?view=2&before=' + previous.before + '&epoch=' + encodeURIComponent(value)
      const code = async (path: string, data?: object, answer = false) => {
        const options = {
          method: data ? 'POST' : 'GET',
          mode: 'same-origin',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(12000),
          ...(data && {
            headers: {
              'content-type': 'application/json',
              ...(answer && { 'idempotency-key': crypto.randomUUID() }),
            },
            body: JSON.stringify(data),
          }),
        } as const
        const response = await fetch(api + path, options)
        if (response.ok) return response.status
        const failure = (await response.json()) as { error?: { code?: string }; detail?: unknown }
        return failure.error?.code === 'invalid_request' && !failure.detail ? response.status : -1
      }
      const old = { view: 2 as const, epoch: previous.epoch }
      const body = {
        ...old,
        expectedTurnId: previous.turn,
        optionId: previous.optionId,
      } satisfies AnswerApprovalRequestV2
      return {
        current: await code(position(epoch)),
        cursor: await code(position(old.epoch)),
        detail: await code('/tools/' + encodeURIComponent(previous.callKey) + '/detail', old),
        answer: await code(
          '/approvals/' + encodeURIComponent(previous.approval) + '/answer?view=2',
          body,
          true,
        ),
      }
    },
    { session, previous, epoch: now.epoch },
  )
  expect(result).toEqual({ current: 200, cursor: 400, detail: 400, answer: 400 })
}
