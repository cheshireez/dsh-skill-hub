/**
 * Standalone build config for dsh-skill-hub (adapted from dsh-web-ui's
 * shared/tsdown.client.ts preset, vendored for a single-package repo).
 *
 * Two artifacts:
 *  - the node half (lib/index.js, lib/invariant.js): plain ESM for the host
 *    process, everything @deepseek-ai external (resolved from the dsh
 *    profile tree at runtime);
 *  - the browser half (lib/client.js): a CJS closure-factory artifact that
 *    calls window.__ModuleLoader__.load({id, factory}) and resolves
 *    externals through the injected require (the loader module table —
 *    cordis DI entities, no globals). CSS Modules are compiled by
 *    lightningcss inside the bundle: importing x.module.css yields the
 *    hashed class map, and the css text auto-injects a
 *    <style data-plugin> tag at factory execution.
 */
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve as resolvePath, sep } from 'node:path'
import type { UserConfig } from 'tsdown'
import { transform } from 'lightningcss'

/** Plugin id stamped into the __ModuleLoader__.load handoff and style tags. */
const ID = 'dsh-skill-hub'

/**
 * The shell's shared module table (vendored from dsh-web-ui's
 * shared/web-platform.ts): the only specifiers the browser loader can
 * answer. Everything else must inline.
 *
 * `@deepseek-ai/dsh-client-store` is deliberately NOT in this table: the
 * loader does not answer it, so the client bundle inlines it (see noExternal
 * below) rather than requiring it at runtime.
 */
const PLATFORM_MODULES = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-web-react',
  '@deepseek-ai/dsh-client-schema-form',
] as const

/** Externals resolved from the loader module table. */
const CLIENT_EXTERNALS: readonly string[] = [...PLATFORM_MODULES]

/**
 * Virtual-id wrapper keeping module CSS away from tsdown's own css pipeline
 * (which requires @tsdown/css). The suffix matters: tsdown's guard matches
 * ids ending in .css, so the virtual id must not.
 */
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

/** Node-half library build. */
function libConfig(): UserConfig {
  return {
    name: ID,
    entry: ['src/index.ts', 'src/invariant.ts'],
    outDir: 'lib',
    format: ['esm'],
    // Emit lib/index.js (not .mjs) to match the package exports map.
    fixedExtension: false,
    platform: 'node',
    target: 'es2024',
    dts: false,
    // clean must stay off: a default clean would wipe the lib/types
    // declarations tsc emitted before tsdown runs (see package.json prebuild).
    clean: false,
    // The cordis framework and the host SDK resolve at runtime from the dsh
    // profile tree, never from this package; their built declarations carry
    // .ts-suffixed relative imports rolldown cannot follow.
    deps: {
      neverBundle: [
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-skill',
        '@deepseek-ai/dsh-host-webserver',
        '@deepseek-ai/dsh-settings',
        '@deepseek-ai/dsh-system-prompt',
      ],
    },
  }
}

/** Browser-half bundle. */
function clientConfig(): UserConfig {
  return {
    name: ID + '/client',
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    // tsdown 0.23 warns that CJS always targets Node; this client artifact is
    // a browser CJS closure-factory, so pin the input conditions explicitly.
    inputOptions: { platform: 'browser' },
    dts: false,
    sourcemap: true,
    clean: false,
    deps: {
      // The shell's shared module table is the only allowed external surface;
      // every other import (zustand/immer engine of dsh-client-store) is inlined
      // because a require() the table cannot answer would throw at runtime.
      neverBundle: [...CLIENT_EXTERNALS],
      alwaysBundle: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
      onlyBundle: ['@deepseek-ai/dsh-client-store', 'zustand', 'immer'],
    },
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env.MODE': JSON.stringify(process.env.NODE_ENV ?? 'production'),
      'import.meta.env': JSON.stringify({ MODE: process.env.NODE_ENV ?? 'production' }),
    },
    plugins: [
      {
        // CSS Modules: compile with lightningcss, emit a class-map export
        // plus a self-injecting <style data-plugin> tag.
        name: 'dsh-css-modules-inline',
        resolveId(source: string, importer: string | undefined) {
          if (!source.endsWith('.module.css')) return null
          const abs = importer !== undefined ? resolvePath(dirname(importer), source) : source
          return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
        },
        async load(virtualId: string) {
          if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
          const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
          // The virtual id otherwise hides the physical stylesheet from Rolldown's watch graph.
          this.addWatchFile(fileId)
          const source = await readFile(fileId)
          const { code, exports: cssExports } = transform({
            filename: fileId,
            code: source,
            cssModules: { pattern: '[hash]_[local]' },
            minify: true,
          })
          const classMap: Record<string, string> = {}
          // Deterministic sort: lightningcss's export iteration order is
          // process-dependent, which would churn lib/client.js on rebuild.
          for (const [local, exp] of Object.entries(cssExports ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
            classMap[local] = exp.name
          }
          // One <style data-plugin> per module file; idempotent under re-evaluation.
          return [
            'const css = ' + JSON.stringify(code.toString()) + ';',
            'const tagId = ' + JSON.stringify(ID + '/' + basename(fileId)) + ';',
            'if (typeof document !== \'undefined\' && document.querySelector(\'style[data-plugin-css=\' + JSON.stringify(tagId) + \']\') === null) {',
            '  const tag = document.createElement(\'style\');',
            '  tag.dataset.plugin = ' + JSON.stringify(ID) + ';',
            '  tag.dataset.pluginCss = tagId;',
            '  tag.textContent = css;',
            '  document.head.appendChild(tag);',
            '}',
            'export default ' + JSON.stringify(classMap) + ';',
          ].join('\n')
        },
      },
    ],
    outputOptions: {
      entryFileNames: 'client.js',
      banner: 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(ID) + ', factory: (require) => {',
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  }
}

/** Standalone build: both faces, no workspace phases. */
export default (): UserConfig[] => [libConfig(), clientConfig()]

