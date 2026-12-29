import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { checkRelease, InstallationError, VERSION } from './installation.js'

const exec = promisify(execFile)
const MAX_COMPRESSED = 64 * 1024 * 1024
const MAX_UNPACKED = 256 * 1024 * 1024
const failed = () =>
  new InstallationError(
    'Cannot download the release. Check the center and network connection, then try again.',
  )
const invalid = () =>
  new InstallationError(
    'Invalid release package. Check that the center serves a complete Linux release.',
  )

// 不带凭证，不跟随重定向。流式计数，响应没有 Content-Length 也有上限。
async function get(url: string, maximum: number) {
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw failed()
    }
    const pieces: Uint8Array[] = []
    let size = 0
    for await (const part of response.body) {
      size += part.length
      if (size > maximum) throw failed()
      pieces.push(part)
    }
    return Buffer.concat(pieces)
  } catch {
    throw failed()
  }
}

// 安装包只允许普通文件和目录。先检查整份清单再解包，禁止链接、越界路径、特殊文件。
async function unpack(archive: string, dir: string) {
  const options = {
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  }
  const { stdout } = await exec(
    'tar',
    ['--numeric-owner', '--quoting-style=escape', '-tzvf', archive],
    options,
  )
  let total = 0
  for (const line of stdout.trimEnd().split('\n')) {
    const row = /^[d-]\S{9}\s+\d+\/\d+\s+(\d+)\s+\S+\s+\S+\s+(.+)$/.exec(line)
    const path = row?.[2]
    if (
      !row ||
      !path ||
      path.startsWith('/') ||
      path.includes('\\') ||
      path.split('/').includes('..')
    )
      throw invalid()
    total += Number(row[1])
    if (total > MAX_UNPACKED) throw invalid()
  }
  await exec(
    'tar',
    ['--keep-old-files', '--no-same-owner', '--no-same-permissions', '-xzf', archive, '-C', dir],
    options,
  )
}

export async function download(serverUrl: string, temp: string, dir: string) {
  const base = serverUrl + '/edge/'
  const manifest: unknown = JSON.parse((await get(base + 'version', 1024)).toString())
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('version' in manifest) ||
    typeof manifest.version !== 'string' ||
    !VERSION.test(manifest.version) ||
    !('sha256' in manifest) ||
    typeof manifest.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(manifest.sha256)
  )
    throw invalid()
  const { version, sha256 } = manifest
  const data = await get(base + 'package.tgz', MAX_COMPRESSED)
  if (createHash('sha256').update(data).digest('hex') !== sha256)
    throw new InstallationError(
      'Release checksum mismatch. No files were replaced. Try again when the center finishes upgrading.',
    )
  const archive = join(temp, 'package.tgz')
  await writeFile(archive, data, { flag: 'wx', mode: 0o600 })
  await unpack(archive, dir)
  await checkRelease(dir, version)
  return version
}
