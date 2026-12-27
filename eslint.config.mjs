import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import { defineConfig, globalIgnores } from 'eslint/config'
import tseslint from 'typescript-eslint'

export default defineConfig(
  globalIgnores(['**/dist/', '**/release/', 'refer/', '.superpowers/']),
  // make gen 的产物
  globalIgnores(['protocol/ts/src/generated.ts']),
  js.configs.recommended,
  tseslint.configs.recommended,
  { files: ['web/**/*.{ts,tsx}'], extends: [reactHooks.configs.flat.recommended] },
)
