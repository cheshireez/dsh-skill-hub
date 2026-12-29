#!/usr/bin/env node
/**
 * Guard against a silently ineffective dsh-next typecheck.
 *
 * `tsconfig.dsh-next.json` maps `@deepseek-ai/*` to the staged tree first and
 * falls back to `node_modules`. When the mapping misses, the fallback wins,
 * `tsc` checks the CURRENT host line, and the run still prints a clean exit
 * code — a green result that proves nothing.
 *
 * Two ways that happened:
 *   1. the map pointed at `.dsh-next/@deepseek-ai` while npm installs into
 *      `.dsh-next/node_modules/@deepseek-ai`;
 *   2. the single `@deepseek-ai/*` pattern never matched subpath specifiers
 *      (`@deepseek-ai/<pkg>/client`): the substitution
 *      `.dsh-next/node_modules/@deepseek-ai/<pkg>/client` is not a file, so
 *      every client type silently came from the installed 0.3 line while the
 *      check claimed to validate the staged 0.4 line.
 *
 * So resolve every `@deepseek-ai/...` specifier imported under `src/` through
 * the exact `paths` table tsc uses (longest matching prefix, first declared
 * pattern on a tie) and require the result to land inside `.dsh-next/` on a
 * file that actually exists.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)
const configPath = join(root, 'tsconfig.dsh-next.json')
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const paths = config.compilerOptions?.paths ?? {}
const stage = join(root, '.dsh-next')

if (!existsSync(join(stage, 'node_modules', '@deepseek-ai'))) {
  console.error('missing .dsh-next staging tree — run scripts/typecheck-dsh-next.mjs first')
  process.exit(1)
}

/** Every `@deepseek-ai/...` module specifier imported by source or tests. */
function collectSpecifiers(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectSpecifiers(full, out)
      continue
    }
    if (!/\.(?:ts|tsx)$/.test(entry.name)) continue
    const text = readFileSync(full, 'utf8')
    const re = /\b(?:from|import|require)\s*\(?\s*['"](@deepseek-ai\/[^'"]+)['"]/g
    for (const match of text.matchAll(re)) {
      out.set(match[1], relative(root, full))
    }
  }
  return out
}

/** `paths` pattern → `{ prefix, suffix } | undefined` (same rule as tsc). */
function parsePattern(pattern) {
  const star = pattern.indexOf('*')
  if (star === -1) return undefined
  return { prefix: pattern.slice(0, star), suffix: pattern.slice(star + 1) }
}

/** tsc's match: longest prefix wins; the first declared pattern wins a tie. */
function selectPattern(specifier) {
  let best
  for (const pattern of Object.keys(paths)) {
    const parsed = parsePattern(pattern)
    if (parsed === undefined) continue
    if (!specifier.startsWith(parsed.prefix) || !specifier.endsWith(parsed.suffix)) continue
    if (specifier.length < parsed.prefix.length + parsed.suffix.length) continue
    if (best === undefined || parsed.prefix.length > best.prefix.length) {
      best = { pattern, ...parsed }
    }
  }
  return best
}

/** Resolve one substituted candidate the way tsc does for a file/folder. */
function resolveCandidate(candidate) {
  const abs = resolve(root, candidate)
  if (!existsSync(abs)) return undefined
  if (statSync(abs).isFile()) return abs
  const pkgPath = join(abs, 'package.json')
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const types = pkg.types ?? pkg.typings
    if (typeof types === 'string') {
      const typed = resolve(abs, types)
      if (existsSync(typed) && statSync(typed).isFile()) return typed
    }
    const main = pkg.main
    if (typeof main === 'string') {
      const typed = resolve(abs, main.replace(/\.js$/, '.d.ts'))
      if (existsSync(typed) && statSync(typed).isFile()) return typed
    }
  }
  const index = join(abs, 'index.d.ts')
  return existsSync(index) ? index : undefined
}

const specifiers = collectSpecifiers(join(root, 'src'), new Map())
const failures = []
const resolvedRows = []

for (const [specifier, source] of [...specifiers].sort((a, b) => a[0].localeCompare(b[0]))) {
  const match = selectPattern(specifier)
  if (match === undefined) {
    failures.push(`${specifier} (${source}): no paths pattern in tsconfig.dsh-next.json matches`)
    continue
  }
  const star = specifier.slice(match.prefix.length, specifier.length - match.suffix.length)
  const candidates = paths[match.pattern]
  if (!Array.isArray(candidates) || !candidates.some((entry) => entry.includes('.dsh-next/'))) {
    failures.push(`${specifier} (${source}): pattern ${match.pattern} has no .dsh-next/ mapping`)
    continue
  }
  let resolved
  for (const candidate of candidates) {
    resolved = resolveCandidate(candidate.replace('*', star))
    if (resolved !== undefined) break
  }
  if (resolved === undefined) {
    failures.push(`${specifier} (${source}): no candidate under pattern ${match.pattern} exists`)
    continue
  }
  const real = realpathSync(resolved)
  if (!real.startsWith(realpathSync(stage) + sep)) {
    failures.push(`${specifier} (${source}): resolves outside .dsh-next → ${relative(root, real)} (silent fallback to node_modules)`)
    continue
  }
  resolvedRows.push(`${specifier} -> ${relative(root, real)}`)
}

if (failures.length > 0) {
  console.error('dsh-next resolution guard failed — tsc would not check the staged host line:')
  for (const failure of failures) console.error('  - ' + failure)
  console.error('fix tsconfig.dsh-next.json paths (subpath patterns must come before @deepseek-ai/*).')
  process.exit(1)
}

const staged = JSON.parse(readFileSync(join(stage, 'node_modules/@deepseek-ai/dsh-client-connection/package.json'), 'utf8'))
const current = JSON.parse(readFileSync(join(root, 'node_modules/@deepseek-ai/dsh-client-connection/package.json'), 'utf8'))
// Same version is fine right after aligning devDeps to the latest host line:
// the mapping is still effective, the run simply equals the normal typecheck
// until the next host line is published and DEFAULT_REF moves again.
const crossChecking = staged.version !== current.version
console.log(`dsh-next check: staged ${staged.version}, current ${current.version}${crossChecking ? '' : ' (same line; no cross-version diff)'}, ${resolvedRows.length} specifiers all resolved inside .dsh-next/`)
