import type {
  ChosenOptions,
  CreateSessionRequest,
  Session,
  SessionOptions,
} from '@nerveagents/protocol'
import { api, ApiError } from './client.js'

function projectPath(id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ApiError('project_not_found', 404)
  return '/projects/' + id
}

export async function projectOptions(id: string, signal: AbortSignal) {
  return api.request<SessionOptions>('GET', projectPath(id) + '/options?agent=codex', undefined, {
    signal,
  })
}

export async function startSession(id: string, options: ChosenOptions) {
  return api.request<Session>(
    'POST',
    projectPath(id) + '/sessions',
    { agent: 'codex', options } satisfies CreateSessionRequest,
    { idempotent: true },
  )
}
