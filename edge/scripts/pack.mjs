// 只用已经装好的依赖。不要复制 pnpm 的 node_modules，里面的链接离开开发目录就不能用了。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { build } from 'tsup'
import pkg from '../package.json' with { type: 'json' }

const require = createRequire(import.meta.url)
const adapter = '@agentclientprotocol/codex-acp'
const sdk = '@agentclientprotocol/sdk'
const version = pkg.version
const args = process.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== '--out-dir' || !args[1]))
  throw new Error('Usage: pack:release [--out-dir directory]')
const output = args[1] ?? 'release'

async function manifest(dir, fields) {
  await writeFile(join(dir, 'package.json'), JSON.stringify(fields, null, 2) + '\n')
}

async function stage(dir) {
  // SDK 和 ws 连同其依赖一起打进程序。ws 里的 CommonJS 代码用 require 加载 Node 自带的模块。
  await build({
    config: 'tsup.config.ts',
    outDir: join(dir, 'dist'),
    noExternal: [sdk, 'zod', 'ws'],
    banner: {
      js: "import {createRequire as makeRequire} from 'node:module'; const require = makeRequire(import.meta.url);",
    },
    silent: true,
  })
  await chmod(join(dir, 'dist/cli.js'), 0o755)
  const { name, type, bin, engines } = pkg
  await manifest(dir, { name, version, type, bin, engines, private: true })
  await writeFile(join(dir, 'RELEASE'), version + '\n')

  // 官方适配器本身就是独立程序。agents/codex.ts 按包名取入口和最低版本，
  // 用 CODEX_PATH 指向机器上的 CLI，不能把适配器默认依赖的 @openai/codex 带进来。
  const meta = require(`${adapter}/package.json`)
  if (meta.version !== pkg.dependencies[adapter] || !meta.minimumCodexVersion)
    throw new Error('Unexpected Codex adapter. Run make setup first.')
  const target = join(dir, 'node_modules', adapter)
  await mkdir(join(target, 'dist'), { recursive: true })
  await copyFile(require.resolve(adapter), join(target, 'dist/index.js'))
  await manifest(target, {
    name: adapter,
    version: meta.version,
    type: meta.type,
    main: 'dist/index.js',
    minimumCodexVersion: meta.minimumCodexVersion,
  })
  await copyFile('node_modules/' + adapter + '/LICENSE', join(target, 'LICENSE'))
  await copyFile('../LICENSE', join(dir, 'LICENSE'))
  await notices(dir)
  // 旧安装器校验下载的压缩包。新服务在准备和切换时再核对实际选中的解包目录。
  const files = {}
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    files[path.slice(dir.length + 1)] = createHash('sha256')
      .update(await readFile(path))
      .digest('hex')
  }
  await writeFile(
    join(dir, 'FILES.sha256'),
    JSON.stringify(files, Object.keys(files).sort()) + '\n',
  )
}

// SDK 引入 zod，协议校验代码引入 ajv。按实际的引用关系找文件，不依赖 pnpm 的目录名。
async function notices(dir) {
  const zod = dirname(createRequire(require.resolve(sdk)).resolve('zod/package.json'))
  const protocol = createRequire(require.resolve('@nerveagents/protocol'))
  const ajv = protocol.resolve('ajv/package.json')
  const using = createRequire(ajv)
  await mkdir(join(dir, 'licenses'))
  for (const [name, from] of [
    ['ws', 'node_modules/ws'],
    ['sdk', 'node_modules/' + sdk],
    ['zod', zod],
    ['ajv', dirname(ajv)],
    ...['fast-deep-equal', 'fast-uri', 'json-schema-traverse'].map((name) => [
      name,
      dirname(using.resolve(name + '/package.json')),
    ]),
  ]) {
    const license = await readFile(join(from, 'LICENSE'), 'utf8')
    await writeFile(join(dir, 'licenses', name), license.replace(/\s*<[^<>\s]+@[^<>\s]+>/g, ''))
  }
}

await mkdir(output, { recursive: true })
const temp = await mkdtemp(join(output, '.pack-'))
try {
  const dir = join(temp, 'package')
  await mkdir(dir)
  await stage(dir)
  const archive = join(temp, 'package.tgz')
  const checksum = join(temp, 'package.sha256')
  // 去掉主机上的用户、时间、权限差异。只写这些文件，不会混进旧的构建结果。
  await promisify(execFile)(
    'tar',
    [
      '--format=ustar',
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '--mode=u+rwX,go+rX,go-w',
      '--use-compress-program=gzip -n',
      '-cf',
      archive,
      '-C',
      dir,
      'RELEASE',
      'FILES.sha256',
      'package.json',
      'LICENSE',
      'licenses',
      'dist',
      'node_modules',
    ],
    { env: { PATH: process.env.PATH, LC_ALL: 'C' } },
  )
  const digest = createHash('sha256')
    .update(await readFile(archive))
    .digest('hex')
  await writeFile(checksum, digest + '\n')
  await rename(archive, join(output, 'package.tgz'))
  await rename(checksum, join(output, 'package.sha256'))
} finally {
  await rm(temp, { recursive: true, force: true })
}
