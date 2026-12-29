#!/usr/bin/env node
import { runCli } from './main.js'

const code = await runCli(process.argv.slice(2), {
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
})
process.exit(code)
