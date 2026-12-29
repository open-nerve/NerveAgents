import { defineConfig } from 'tsup'

export default defineConfig({
  // `checkdir-child` 由程序自己启动，要和它放在一起
  entry: { cli: 'src/cli/bin.ts', 'checkdir-child': 'src/checkdir-child.ts' },
  format: 'esm',
  target: 'node22',
  clean: true,
})
