import { defineConfig } from 'tsup'

export default defineConfig({
  entry: { cli: 'src/cli/bin.ts' },
  format: 'esm',
  target: 'node22',
  clean: true,
})
