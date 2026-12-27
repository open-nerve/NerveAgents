import type { AgentKind } from '@nerveagents/protocol'
import type { AgentProfile } from '../driver/types.js'
import { codexProfile } from './codex.js'

export const agentProfiles: Record<
  AgentKind,
  (cfg: { cliPath?: string; adapterCommand?: string[] }) => AgentProfile
> = { codex: codexProfile }
