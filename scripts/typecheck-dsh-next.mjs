#!/usr/bin/env node
/**
 * Prepare a dsh-next typecheck overlay for the NEXT host line.
 *
 * The plugin is built against the installed host (`node_modules`), and devDeps
 * follow it. A host upgrade mostly reaches us as a *runtime* break the compiler
 * never saw — issue #27 (`requestRejection` removed) shipped inside a peer range
 * the manifest already accepted. This script stages the newer host packages in
 * `.dsh-next/` so `tsc -p tsconfig.dsh-next.json` checks the same sources against
 * them; edit the constant below and re-run when the host line moves.
 *
 * Usage: node scripts/typecheck-dsh-next.mjs [--ref <version>]
 */
import { execFileSync } from 'node:child_process'
import { cpSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** The host line this plugin is checked against. */
const DEFAULT_REF = '0.4.0-rc.1'

/** Packages the plugin's type surface actually imports from the host. */
const PACKAGES = [
  'dsh-client-connection',
  // dsh 0.4's ui-input-trigger d.ts re-exports its contract from
  // @deepseek-ai/dsh-client-input-trigger/client without listing it as a
  // dependency; stage it explicitly (and keep it in devDependencies) or the
  // re-export degrades to `any` and hides contract drift.
  'dsh-client-input-trigger',
  'dsh-client-locale',
  'dsh-client-store',
  'dsh-client-ui-input-trigger',
  'dsh-client-ui-plugin-manager',
  'dsh-client-ui-settings',
  'dsh-client-ui-slots',
  'dsh-host-webserver',
  'dsh-session',
  'dsh-session-query',
  'dsh-settings',
  'dsh-skill',
  'dsh-system-prompt',
]

const ref = process.argv.includes('--ref') ? process.argv[process.argv.indexOf('--ref') + 1] : DEFAULT_REF
const root = new URL('..', import.meta.url).pathname
const stage = join(root, '.dsh-next')
const scope = join(stage, 'node_modules', '@deepseek-ai')

rmSync(stage, { recursive: true, force: true })
mkdirSync(scope, { recursive: true })
writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: 'dsh-next-stage', private: true }, null, 2))

const specs = PACKAGES.map((name) => `@deepseek-ai/${name}@${ref}`)
// cordis / schemastery are the peers the staged packages themselves resolve;
// pin them to what the staged line declares so the check is not skewed by the
// installed line's copies.
specs.push('@deepseek-ai/cordis@~4.3.0', '@deepseek-ai/schemastery@~3.21.0')

execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', ...specs], {
  cwd: stage,
  stdio: 'inherit',
  env: { ...process.env, npm_config_package_lock: 'false' },
})

// `paths` must land on real directories: npm keeps the package as a symlink into
// its own store, and tsc would follow it out of the staged tree. Swap each link
// for a dereferenced copy of the directory it points at.
for (const name of [...PACKAGES, 'cordis', 'schemastery']) {
  const target = join(scope, name)
  if (!lstatSync(target).isSymbolicLink()) continue
  const resolved = readlinkSync(target)
  rmSync(target, { recursive: true, force: true })
  cpSync(resolve(scope, resolved), target, { recursive: true, dereference: true })
}

const installed = JSON.parse(readFileSync(join(scope, 'dsh-client-connection', 'package.json'), 'utf8'))
if (installed.version !== ref) {
  throw new Error(`staged ${installed.version}, expected ${ref}`)
}
console.log(`staged ${PACKAGES.length} packages from dsh ${installed.version} in ${stage}`)
console.log('now run: npx tsc -p tsconfig.dsh-next.json --noEmit')
