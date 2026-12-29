import pkg from '../../package.json' with { type: 'json' }
import { homeDir } from '../config/config.js'
import { compareVersions } from '../driver/version.js'
import { lastFailure } from '../service/logging.js'
import { readStatus, type LocalStatus } from '../service/status.js'
import type { CliIO } from './main.js'

const advice = {
  revoked: 'The credential was revoked. Add this machine again in the web app.',
  replaced: 'Another program is using this machine credential. Stop it or enroll separately.',
  needs_upgrade: 'Run nerveagents-edge upgrade on this machine.',
  connecting: 'Waiting for the center.',
  online: '',
}

function describe(state: LocalStatus) {
  const result = [
    `nerveagents-edge ${state.version}: ${state.recovering ? 'recovering' : state.link}`,
    state.recovering ? 'Finishing interrupted turns before connecting.' : advice[state.link],
    state.link === 'connecting' || state.link === 'needs_upgrade' ? state.problem : undefined,
    `Running turns: ${state.runningTurns}. Records awaiting confirmation: ${state.waitingRecords}.`,
  ]
  if (!state.agents?.length) result.push('Agent detection pending.')
  for (const agent of state.agents ?? []) {
    if (
      agent.installed &&
      agent.version &&
      agent.minVersion &&
      compareVersions(agent.version, agent.minVersion) < 0
    ) {
      result.push(`Codex ${agent.version} is too old. Upgrade to ${agent.minVersion} or later.`)
      continue
    }
    const signIn =
      agent.signedIn === undefined
        ? 'sign-in unknown'
        : agent.signedIn
          ? 'signed in'
          : 'not signed in'
    result.push(
      agent.installed
        ? `Codex ${agent.version ?? '(unknown version)'}: ${signIn}.`
        : 'Codex not installed or unavailable. Check its path in config.json.',
    )
  }
  const { spool, commands, turns } = state.damaged
  if (spool + commands + turns > 0)
    result.push(
      `Found damaged files at startup: spool ${spool}, commands ${commands}, turns ${turns}. Check local storage.`,
    )
  if (state.storageIssue === 'spool_full')
    result.push(
      'Recent spool_full: a session reached its pending record limit. Check the connection to the center.',
    )
  if (state.storageIssue === 'storage_error')
    result.push('Recent storage_error: check free space and write permissions.')
  if (state.logError) result.push('Cannot write edge.log. Check free space and permissions.')
  if (state.lastError) result.push('Last warning or error: ' + state.lastError)
  return result.filter(Boolean).join('\n') + '\n'
}

export async function status(io: CliIO): Promise<number> {
  try {
    const home = homeDir(process.env)
    const state = await readStatus(home)
    if (!state) {
      io.stdout(
        `nerveagents-edge ${pkg.version} is not running. Check the user service and nerveagents-edge logs.\n` +
          lastFailure(home),
      )
      return 1
    }
    io.stdout(describe(state))
    return 0
  } catch {
    io.stderr(
      'Cannot read local status. Check the user service and permissions for the run directory.\n',
    )
    return 2
  }
}
