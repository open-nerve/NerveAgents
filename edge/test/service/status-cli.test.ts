import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { status } from '../../src/cli/status.js'
import { acquireLock } from '../../src/service/lock.js'
import { serveStatus, type LocalStatus } from '../../src/service/status.js'

it('shows connection, version, agent, recovery, pending work, damage and write failures', async ({
  onTestFinished,
}) => {
  const home = await mkdtemp(join(tmpdir(), 'nerveagents-status-cli-'))
  onTestFinished(() => rm(home, { recursive: true }))
  vi.stubEnv('NERVEAGENTS_HOME', home)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const call = async (code = 0) => {
    let message = ''
    const write = (s: string) => {
      message += s
    }
    expect(await status({ stdout: write, stderr: write })).toBe(code)
    return message
  }
  expect(await call(1)).toMatch(/not running/)
  onTestFinished(await acquireLock(home))
  expect(await call(2)).toMatch(/status/)
  let state: LocalStatus = {
    link: 'online',
    version: '1.2.7',
    recovering: false,
    runningTurns: 2,
    waitingRecords: 458,
    agents: [{ kind: 'codex', version: '2.3.0', installed: true, signedIn: true }],
    damaged: { spool: 0, commands: 0, turns: 0 },
  }
  onTestFinished(
    await serveStatus(
      home,
      () => state,
      () => {},
    ),
  )
  const info = await call()
  for (const part of ['online', '1.2.7', '2.3.0', 'signed in', '2', '458'])
    expect(info).toContain(part)
  state = { ...state, link: 'connecting', recovering: true }
  expect(await call()).toMatch(/recovering/)
  state = { ...state, link: 'needs_upgrade', recovering: false }
  expect(await call()).toMatch(/nerveagents-edge upgrade/)
  state = { ...state, link: 'replaced' }
  expect(await call()).toMatch(/another program.*credential/i)
  state = { ...state, link: 'revoked' }
  expect(await call()).toMatch(/revoked/)
  state = {
    ...state,
    link: 'online',
    storageIssue: 'spool_full',
    logError: true,
    damaged: { spool: 1, commands: 0, turns: 0 },
    lastError: 'turn interrupted',
  }
  const damaged = await call()
  for (const part of ['spool_full', 'damaged', 'edge.log', 'turn interrupted'])
    expect(damaged).toContain(part)
  state = { ...state, storageIssue: 'storage_error', agents: [{ kind: 'codex', installed: false }] }
  expect(await call()).toMatch(/storage_error/)
  expect(await call()).toMatch(/not installed/)
  state = {
    ...state,
    agents: [{ kind: 'codex', installed: true, version: '1.0.0', minVersion: '1.1.0' }],
  }
  expect(await call()).toMatch(/upgrade.*1\.1\.0/i)
  state = {
    ...state,
    agents: [{ kind: 'codex', installed: true, version: '2.0.0', signedIn: false }],
  }
  expect(await call()).toMatch(/not signed in/)
})
