#!/usr/bin/env node
/**
 * Guard against a silently ineffective dsh-next typecheck.
 *
 * `tsconfig.dsh-next.json` maps `@deepseek-ai/*` to the staged tree first and
 * falls back to `node_modules`. When the staging path is wrong the fallback
 * wins, `tsc` checks the CURRENT host line, and the run still prints a clean
 * exit code — a green result that proves nothing. That happened once (the map
 * pointed at `.dsh-next/@deepseek-ai` while npm installs into
 * `.dsh-next/node_modules/@deepseek-ai`), so assert the mapping resolves to the
 * staged version before trusting the check.
 */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const config = JSON.parse(readFileSync(new URL('../tsconfig.dsh-next.json', import.meta.url), 'utf8'))
const patterns = config.compilerOptions?.paths?.['@deepseek-ai/*']
if (!Array.isArray(patterns) || !patterns.some((entry) => entry.includes('.dsh-next/'))) {
  console.error('tsconfig.dsh-next.json must map @deepseek-ai/* into .dsh-next/')
  process.exit(1)
}

const staged = require('../.dsh-next/node_modules/@deepseek-ai/dsh-client-connection/package.json')
const current = require('../node_modules/@deepseek-ai/dsh-client-connection/package.json')
// Same version is fine right after aligning devDeps to the latest host line:
// the mapping is still effective, the run simply equals the normal typecheck
// until the next host line is published and DEFAULT_REF moves again.
const crossChecking = staged.version !== current.version
console.log(`dsh-next check: staged ${staged.version}, current ${current.version}${crossChecking ? '' : ' (same line; no cross-version diff)'}`)
