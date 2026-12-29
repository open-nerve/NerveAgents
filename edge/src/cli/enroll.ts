import { link, lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { EnrollRequest, EnrollResponse } from '@nerveagents/protocol'
import { isEnrollResponse } from '@nerveagents/protocol/validate'
import { loadConfig, serverAddress } from '../config/config.js'
import { createAcpDriver } from '../driver/acp/acp-driver.js'
import type { AgentProfile } from '../driver/types.js'
import { isTooOld } from '../driver/version.js'
import { isId, syncDir, writeWhole } from '../store/files.js'

export interface Enrollment {
  server: string
  code: string
  insecure: boolean
}

// Only these messages may go to the terminal. Never print a response, URL or thrown error.
export class EnrollmentError extends Error {}

const uncertain =
  'Enrollment could not be confirmed. Check the machine list before trying a new code.'
const incomplete =
  'Incomplete enrollment. Keep the files, check the machine list and repair the installation before retrying.'
const lost =
  'The local enrollment could not be saved. Check the machine list, remove the incomplete machine there, uninstall the incomplete local installation and use a new code.'
const retry =
  'The machine was registered. Check disk space and permissions, then retry the same installation. Do not request another code yet.'
const files = ['credential', 'config.json'] as const

async function checkCodex(profile: AgentProfile) {
  const driver = createAcpDriver(profile)
  try {
    const status = await driver.detect()
    if (!status.installed)
      throw new EnrollmentError('Install Codex CLI and sign in before enrolling.')
    if (isTooOld({ installed: true, ...(status.version && { version: status.version }) }, profile))
      throw new EnrollmentError('Upgrade Codex CLI before enrolling.')
    if (status.signedIn === false)
      throw new EnrollmentError('Sign in to Codex CLI on this machine before enrolling.')
    if (status.signedIn !== true)
      throw new EnrollmentError('Could not verify Codex sign-in. Check Codex CLI and try again.')
  } finally {
    await driver.close()
  }
}

async function body(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let length = 0
  if (!response.body) return
  for await (const chunk of response.body) {
    length += chunk.byteLength
    if (length > 64 * 1024) return
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function refused(data: unknown) {
  if (!data || typeof data !== 'object' || !('error' in data)) return
  const error = data.error
  if (!error || typeof error !== 'object' || !('code' in error)) return
  switch (error.code) {
    case 'enroll_code_invalid':
      return 'invalid'
    case 'enroll_code_expired':
      return 'expired'
    case 'enroll_code_revoked':
      return 'revoked'
    case 'enroll_code_used':
      return 'already used'
  }
}

async function redeem(serverUrl: string, code: string): Promise<EnrollResponse> {
  const request: EnrollRequest = {
    code,
    hostname: hostname(),
    platform: process.platform,
    arch: process.arch,
  }
  try {
    const response = await fetch(serverUrl + '/api/edge/enroll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
    const data = await body(response)
    if (response.status >= 400 && response.status < 500) {
      const reason = refused(data)
      if (reason)
        throw new EnrollmentError(
          `Enrollment code is ${reason}. Check the machine list and request a new code.`,
        )
    }
    if (
      response.status === 201 &&
      isEnrollResponse(data) &&
      isId(data.machineId) &&
      /^\S+$/.test(data.credential)
    )
      return data
  } catch (error) {
    if (error instanceof EnrollmentError) throw error
  }
  throw new EnrollmentError(uncertain)
}

async function inspect(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new EnrollmentError(incomplete)
  }
}

// Hard links let us finish either half of a previous commit without replacing unrelated files.
async function finish(home: string, stage: string) {
  const missing: string[] = []
  for (const name of files) {
    const source = join(stage, name)
    const target = join(home, name)
    const existing = await inspect(target)
    if (!existing) missing.push(name)
    else {
      const original = await lstat(source)
      if (existing.ino !== original.ino || existing.dev !== original.dev)
        throw new EnrollmentError(incomplete)
    }
  }
  for (const name of missing) await link(join(stage, name), join(home, name))
  await syncDir(home)
  await rm(stage, { recursive: true })
  await syncDir(home)
}

async function privateEntry(path: string, directory = false) {
  const file = await lstat(path)
  if (
    !(directory ? file.isDirectory() : file.isFile()) ||
    file.uid !== process.getuid!() ||
    file.mode & 0o077 ||
    file.size > 512 * 1024
  )
    throw new EnrollmentError(incomplete)
}

// A recovery record holds both pieces until the final names are durable. Never
// overwrite a different installation, even if the previous process died midway.
async function materialize(stage: string, serverUrl: string) {
  const path = join(stage, 'receipt')
  if (!(await inspect(path))) {
    if (!(await inspect(join(stage, 'config.json'))) || !(await inspect(join(stage, 'credential'))))
      throw new EnrollmentError(lost)
    return
  }
  await privateEntry(path)
  const receipt = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  const { response, cliPath, insecure } = receipt
  if (
    !isEnrollResponse(response) ||
    !isId(response.machineId) ||
    !/^\S+$/.test(response.credential) ||
    receipt.serverUrl !== serverUrl ||
    typeof insecure !== 'boolean' ||
    typeof cliPath !== 'string' ||
    !isAbsolute(cliPath)
  )
    throw new EnrollmentError(incomplete)
  const config = {
    serverUrl,
    machineId: response.machineId,
    insecure,
    agents: { codex: { cliPath } },
  }
  const content = {
    credential: response.credential + '\n',
    'config.json': JSON.stringify(config, null, 2) + '\n',
  }
  for (const name of files) {
    const target = join(stage, name)
    if (!(await inspect(target))) {
      await rm(target + '.tmp', { force: true })
      await writeWhole(target, content[name])
    } else {
      await privateEntry(target)
      if ((await readFile(target, 'utf8')) !== content[name]) throw new EnrollmentError(incomplete)
    }
  }
}

async function resume(home: string, stage: string, serverUrl: string) {
  try {
    await privateEntry(stage, true)
    const allowed = new Set([
      'receipt',
      'receipt.tmp',
      ...files,
      ...files.map((name) => name + '.tmp'),
    ])
    if ((await readdir(stage)).some((name) => !allowed.has(name)))
      throw new EnrollmentError(incomplete)
    // Both final files are durable before cleanup starts. A crash during cleanup
    // can leave any subset of the private links. Do not recreate them as new files.
    const active = await Promise.all(files.map((name) => inspect(join(home, name))))
    if (active.every((item) => item?.isFile())) {
      for (const [index, name] of files.entries()) {
        const staged = await inspect(join(stage, name))
        if (staged && (staged.ino !== active[index]?.ino || staged.dev !== active[index]?.dev)) {
          throw new EnrollmentError(incomplete)
        }
      }
      if ((await loadConfig(home)).serverUrl !== serverUrl) throw new EnrollmentError(incomplete)
      await syncDir(home)
      await rm(stage, { recursive: true })
      await syncDir(home)
      return
    }
    await materialize(stage, serverUrl)
    for (const name of files) await privateEntry(join(stage, name))
    const config = await loadConfig(stage)
    if (config.serverUrl !== serverUrl) throw new EnrollmentError(incomplete)
    await finish(home, stage)
  } catch (error) {
    if (error instanceof EnrollmentError) throw error
    throw new EnrollmentError(retry)
  }
}

/** The caller holds the maintenance lock. No retry after sending a one-time code. */
export async function registerMachine(
  home: string,
  { server, code, insecure }: Enrollment,
  profile: AgentProfile,
  prepare: (action: 'install' | 'verify') => Promise<void>,
) {
  let serverUrl: string
  try {
    serverUrl = serverAddress(server, insecure)
  } catch {
    throw new EnrollmentError(
      'Use an HTTPS server address without credentials, query or fragment. HTTP requires --insecure.',
    )
  }
  const stage = join(home, '.enroll')
  if (await inspect(stage)) {
    await prepare('verify')
    return resume(home, stage, serverUrl)
  }
  const existing = await Promise.all(files.map((name) => inspect(join(home, name))))
  if (existing.every((item) => item?.isFile()))
    throw new EnrollmentError(
      'This machine is already enrolled. Run nerveagents-edge status or install-service.',
    )
  if (existing.some(Boolean)) throw new EnrollmentError(incomplete)
  await checkCodex(profile)
  await prepare('install')
  const response = await redeem(serverUrl, code)
  try {
    await mkdir(stage, { mode: 0o700 })
    const receipt = { response, serverUrl, insecure, cliPath: profile.cliPath }
    await writeWhole(join(stage, 'receipt'), JSON.stringify(receipt))
    await syncDir(home)
  } catch {
    throw new EnrollmentError(lost)
  }
  await resume(home, stage, serverUrl)
}
