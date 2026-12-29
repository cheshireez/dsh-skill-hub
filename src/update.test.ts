import { beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  applyUpdate,
  checkLatestRelease,
  compareVersions,
  CURRENT_VERSION,
  detectInstallContext,
  dshCommand,
  isUpdateAvailable,
  parseVersion,
  pendingRestartVersion,
  resetPendingRestart,
  resetUpdateCache,
} from './update.ts'

const REPO = 'cheshireez/dsh-skill-hub'

/** A fetch stub that answers the registry and the GitHub API from separate routes. */
function routedFetch(routes: { registry?: () => Response; github?: () => Response }): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('registry.npmjs.org')) {
      if (routes.registry === undefined) throw new Error('registry unreachable')
      return routes.registry()
    }
    if (routes.github === undefined) throw new Error('github unreachable')
    return routes.github()
  }) as typeof fetch
}

/** Registry answer carrying one published version. */
function registryVersion(version: string): () => Response {
  return () => new Response(JSON.stringify({ name: 'dsh-skill-hub', version }), { status: 200 })
}

/** GitHub latest-release answer carrying one tag. */
function githubTag(tag: string): () => Response {
  return () => new Response(JSON.stringify({ tag_name: tag, html_url: 'https://github.com/' + REPO + '/releases/tag/' + tag }), { status: 200 })
}

describe('CURRENT_VERSION', () => {
  it('matches the package manifest version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(CURRENT_VERSION).toBe(pkg.version)
  })
})

describe('parseVersion', () => {
  it('parses plain and v-prefixed semver tags', () => {
    expect(parseVersion('0.1.0')).toEqual([0, 1, 0])
    expect(parseVersion('v1.20.300')).toEqual([1, 20, 300])
  })

  it('rejects non-semver tags and prerelease junk', () => {
    expect(parseVersion('latest')).toBeNull()
    expect(parseVersion('v1.2')).toBeNull()
    expect(parseVersion('v1.2.3-beta')).toBeNull()
  })
})

describe('compareVersions', () => {
  it('orders numeric components correctly', () => {
    expect(compareVersions('0.1.0', '0.1.1')).toBeLessThan(0)
    expect(compareVersions('0.2.0', '0.10.0')).toBeLessThan(0)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.1.0', '1.0.9')).toBeGreaterThan(0)
  })
})

describe('isUpdateAvailable', () => {
  it('is true only for strictly newer latest versions', () => {
    expect(isUpdateAvailable('0.1.0', '0.1.1')).toBe(true)
    expect(isUpdateAvailable('0.1.0', '0.1.0')).toBe(false)
    expect(isUpdateAvailable('0.2.0', '0.1.9')).toBe(false)
  })
})

describe('checkLatestRelease — 数据源', () => {
  beforeEach(() => { resetUpdateCache() })

  it('prefers the npm dist-tag and never asks GitHub', async () => {
    let githubCalls = 0
    const result = await checkLatestRelease(REPO, routedFetch({
      registry: registryVersion('9.9.9'),
      github: () => { githubCalls += 1; return githubTag('v1.0.0')() },
    }), { refresh: true })
    expect(result.source).toBe('npm')
    expect(result.latestVersion).toBe('9.9.9')
    expect(result.updateAvailable).toBe(true)
    // Release URL is derived from the version instead of costing a second request.
    expect(result.url).toBe('https://github.com/' + REPO + '/releases/tag/v9.9.9')
    expect(githubCalls).toBe(0)
  })

  it('falls back to the GitHub release when the registry is unreachable', async () => {
    const result = await checkLatestRelease(REPO, routedFetch({
      registry: () => { throw new Error('ECONNRESET') },
      github: githubTag('v9.9.9'),
    }), { refresh: true })
    expect(result.source).toBe('github')
    expect(result.latestVersion).toBe('9.9.9')
    expect(result.updateAvailable).toBe(true)
  })

  it('falls back when the registry only has a prerelease tag', async () => {
    // 本项目对外只发 x.y.z；预发布形态交给 GitHub 兜底，而不是拿比不了的东西去比。
    const result = await checkLatestRelease(REPO, routedFetch({
      registry: registryVersion('9.9.9-rc.1'),
      github: githubTag('v8.8.8'),
    }), { refresh: true })
    expect(result.source).toBe('github')
    expect(result.latestVersion).toBe('8.8.8')
  })

  it('reports up to date when the published version matches', async () => {
    const result = await checkLatestRelease(REPO, routedFetch({ registry: registryVersion(CURRENT_VERSION) }), { refresh: true })
    expect(result.source).toBe('npm')
    expect(result.updateAvailable).toBe(false)
    expect(result.latestVersion).toBe(CURRENT_VERSION)
  })

  it('treats a GitHub 404 as no release', async () => {
    const result = await checkLatestRelease(REPO, routedFetch({
      registry: () => new Response('', { status: 404 }),
      github: () => new Response('', { status: 404 }),
    }), { refresh: true })
    expect(result.latestVersion).toBeNull()
    expect(result.updateAvailable).toBe(false)
    expect(result.error).toBe('no release published yet')
  })

  it('surfaces fetch failures without throwing', async () => {
    const result = await checkLatestRelease(REPO, routedFetch({
      registry: () => { throw new Error('registry down') },
      github: () => { throw new Error('network down') },
    }), { refresh: true })
    expect(result.latestVersion).toBeNull()
    expect(result.error).toBe('network down')
  })

  it('passes an abort signal to both registry and GitHub outbound requests', async () => {
    const seen: Array<AbortSignal | null | undefined> = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.signal)
      if (String(input).includes('registry.npmjs.org')) throw new Error('registry down')
      return githubTag('v9.9.9')()
    }) as typeof fetch
    const result = await checkLatestRelease(REPO, fetchImpl, { refresh: true })
    expect(result.source).toBe('github')
    expect(seen).toHaveLength(2)
    expect(seen.every((signal) => signal instanceof AbortSignal)).toBe(true)
  })

  it('refuses oversized registry and GitHub response bodies', async () => {
    const oversized = () => new Response('{}', { status: 200, headers: { 'content-length': String(999_999_999) } })
    const fallback = await checkLatestRelease(REPO, routedFetch({
      registry: oversized,
      github: githubTag('v9.9.9'),
    }), { refresh: true })
    expect(fallback.source).toBe('github')
    expect(fallback.latestVersion).toBe('9.9.9')

    const failed = await checkLatestRelease(REPO, routedFetch({
      registry: oversized,
      github: oversized,
    }), { refresh: true })
    expect(failed.latestVersion).toBeNull()
    expect(failed.error).toContain('byte limit')
  })

  it('ignores a release html_url outside the expected GitHub repository', async () => {
    for (const htmlUrl of [
      'https://evil.example/' + REPO + '/releases/tag/v9.9.9',
      'https://github.com/other/repo/releases/tag/v9.9.9',
      'javascript:alert(1)',
    ]) {
      const result = await checkLatestRelease(REPO, routedFetch({
        registry: () => { throw new Error('registry down') },
        github: () => new Response(JSON.stringify({ tag_name: 'v9.9.9', html_url: htmlUrl }), { status: 200 }),
      }), { refresh: true })
      expect(result.url).toBe('https://github.com/' + REPO + '/releases/tag/v9.9.9')
    }
  })
})

describe('checkLatestRelease — 缓存', () => {
  beforeEach(() => { resetUpdateCache() })

  /** Counts registry hits so a cached reply is visible as "no second request". */
  function countingFetch(): { fetchImpl: typeof fetch; calls: () => number } {
    let calls = 0
    const fetchImpl = routedFetch({
      registry: () => { calls += 1; return registryVersion('9.9.9')() },
    })
    return { fetchImpl, calls: () => calls }
  }

  it('reuses a fresh result instead of hitting the network twice', async () => {
    const { fetchImpl, calls } = countingFetch()
    await checkLatestRelease(REPO, fetchImpl, { now: 1_000 })
    const second = await checkLatestRelease(REPO, fetchImpl, { now: 2_000 })
    expect(calls()).toBe(1)
    expect(second.latestVersion).toBe('9.9.9')
  })

  it('re-checks once the TTL has passed', async () => {
    const { fetchImpl, calls } = countingFetch()
    await checkLatestRelease(REPO, fetchImpl, { now: 0 })
    await checkLatestRelease(REPO, fetchImpl, { now: 11 * 60 * 1000 })
    expect(calls()).toBe(2)
  })

  it('re-checks when refresh is requested, even inside the TTL', async () => {
    const { fetchImpl, calls } = countingFetch()
    await checkLatestRelease(REPO, fetchImpl, { now: 0 })
    await checkLatestRelease(REPO, fetchImpl, { now: 1, refresh: true })
    expect(calls()).toBe(2)
  })

  it('replays the cached verdict without re-deriving the version', async () => {
    const { fetchImpl } = countingFetch()
    const first = await checkLatestRelease(REPO, fetchImpl, { now: 0 })
    const replayed = await checkLatestRelease(REPO, fetchImpl, { now: 1 })
    // 缓存的是完整结论：currentVersion 覆盖成当前进程版本，其余字段原样复用。
    expect(replayed).toEqual({ ...first, currentVersion: CURRENT_VERSION })
  })
})

describe('detectInstallContext', () => {
  /** Build a throwaway directory tree and return a file URL inside it. */
  function makeTree(relative: string): string {
    const root = mkdtempSync(join(tmpdir(), 'dsh-hub-install-'))
    const file = join(root, relative)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '')
    return pathToFileURL(file).href
  }

  it('recognises a copy installed into a profile', () => {
    const url = makeTree('profiles/web/node_modules/dsh-skill-hub/lib/index.js')
    const context = detectInstallContext(url)
    expect(context.kind).toBe('profile')
    expect(context.profileName).toBe('web')
  })

  it('treats a linked working copy as development', () => {
    const url = makeTree('projects/dsh-skill-hub/lib/index.js')
    const context = detectInstallContext(url)
    expect(context.kind).toBe('development')
    expect(context.reason).toContain('linked from a working directory')
  })

  it('recognises a profile whose packages resolve through the .pnpm store', () => {
    // isolated linker 下 realpath 会穿过 .pnpm/<id>/node_modules/ —— 仍然是装在 profile 里。
    const url = makeTree('profiles/desktop/node_modules/.pnpm/dsh-skill-hub@0.3.36/node_modules/dsh-skill-hub/lib/index.js')
    const context = detectInstallContext(url)
    expect(context.kind).toBe('profile')
    expect(context.profileName).toBe('desktop')
  })
})

describe('applyUpdate', () => {
  beforeEach(() => { resetPendingRestart() })

  /** A runner stub that records the command and answers with the given result. */
  function recordingRun(result: { code: number | null; stdout?: string; stderr?: string; timedOut?: boolean }) {
    const calls: string[][] = []
    const runImpl = (async (command: string, args: readonly string[]) => {
      calls.push([command, ...args])
      return { code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '', timedOut: result.timedOut ?? false }
    }) as never
    return { runImpl, calls }
  }

  it('refuses anything that is not a plain x.y.z version', async () => {
    const { runImpl, calls } = recordingRun({ code: 0 })
    for (const bad of ['latest', '0.3', '0.3.35-rc.1', '0.3.35 && rm -rf /', '']) {
      const result = await applyUpdate(bad, 'web', runImpl)
      expect(result.ok).toBe(false)
      expect(result.appliedVersion).toBeNull()
    }
    // 一次命令都没跑：非法版本绝不能进到参数里。
    expect(calls).toEqual([])
  })

  it('refuses a profile name with unexpected characters', async () => {
    const { runImpl, calls } = recordingRun({ code: 0 })
    const result = await applyUpdate('0.3.35', '../evil', runImpl)
    expect(result.ok).toBe(false)
    expect(calls).toEqual([])
  })

  it('installs the exact version through dsh plugin and marks the restart', async () => {
    const { runImpl, calls } = recordingRun({ code: 0, stdout: 'done' })
    const result = await applyUpdate('0.3.35', 'web', runImpl, { file: 'dsh', args: [] })
    expect(result).toEqual({ ok: true, appliedVersion: '0.3.35' })
    // `--config.minimum-release-age=0` 必须在 target 前面：用户点更新的时机
    // 恰好是新版本还没过 pnpm 的保护窗口。
    expect(calls[0]).toEqual(['dsh', 'plugin', '--profile', 'web', 'add', '--config.minimum-release-age=0', 'dsh-skill-hub@0.3.35'])
    expect(pendingRestartVersion()).toBe('0.3.35')
  })

  it('passes the launch environment through to the child', async () => {
    const seen: Array<Record<string, string> | undefined> = []
    const runImpl = (async (_command: string, _args: readonly string[], _timeoutMs: number, _cwd?: string, env?: Record<string, string>) => {
      seen.push(env)
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }) as never
    const result = await applyUpdate('0.3.36', 'desktop', runImpl, {
      file: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      args: ['--expose-internals', '/x/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    })
    expect(result).toEqual({ ok: true, appliedVersion: '0.3.36' })
    // 没有 ELECTRON_RUN_AS_NODE，desktop 的 CLI 会被当成 GUI 启动，什么都不会发生。
    expect(seen).toEqual([{ ELECTRON_RUN_AS_NODE: '1' }])
  })

  it('surfaces the tail of the failure output', async () => {
    const { runImpl } = recordingRun({ code: 1, stderr: 'ERR_PNPM_FETCH_404\nthe package was not found\n' })
    const result = await applyUpdate('9.9.9', 'web', runImpl)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('ERR_PNPM_FETCH_404')
    expect(pendingRestartVersion()).toBeUndefined()
  })

  it('reports a timeout instead of hanging', async () => {
    const { runImpl } = recordingRun({ code: null, timedOut: true })
    const result = await applyUpdate('0.3.35', 'web', runImpl)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('timed out')
  })

  it('clears the cached check so the next read comes from disk', async () => {
    const { runImpl } = recordingRun({ code: 0 })
    await checkLatestRelease(REPO, routedFetch({ registry: registryVersion('9.9.9') }), { now: 0 })
    await applyUpdate('0.3.35', 'web', runImpl)
    const after = await checkLatestRelease(REPO, routedFetch({ registry: registryVersion('9.9.9') }), { now: 1 })
    expect(after.pendingRestartVersion).toBe('0.3.35')
  })
})

describe('dshCommand', () => {
  it('reuses the current process entry when it is a dsh CLI carrier', () => {
    const cmd = dshCommand(['/usr/local/bin/node', '/opt/dsh/lib/bin.js', 'web'], '/usr/local/bin/node', ['--import', 'tsx'])
    expect(cmd.file).toBe('/usr/local/bin/node')
    expect(cmd.args).toEqual(['--import', 'tsx', '/opt/dsh/lib/bin.js'])
    // 源码运行要靠入口旁边的 cwd 解析 execArgv 里的 tsx/esm。
    expect(cmd.cwd).toBe('/opt/dsh/lib')
  })

  it('accepts the dsh shim itself as an entry', () => {
    const cmd = dshCommand(['node', '/Users/x/.local/node/bin/dsh'], 'node', [])
    expect(cmd.args).toEqual(['/Users/x/.local/node/bin/dsh'])
  })

  it('falls back to PATH when the entry is not a dsh CLI carrier', () => {
    // Electron 宿主、vitest、任意脚本都不该被当成 dsh 重新拉起。
    expect(dshCommand(['node', '/opt/app/vitest.mjs'], 'node', [])).toEqual({ file: 'dsh', args: [] })
    expect(dshCommand(['node'], 'node', [])).toEqual({ file: 'dsh', args: [] })
  })

  it('never chdirs into an asar archive', () => {
    const entry = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/node_modules/@deepseek-ai/dsh/lib/bin.js'
    const cmd = dshCommand(['node', entry], 'node', [])
    expect(cmd.cwd).toBeUndefined()
    expect(cmd.args).toEqual([entry])
  })

  it('launches the Desktop host CLI instead of PATH for the reserved profile', () => {
    // Desktop 宿主：走它自带的 cli.js，那是唯一允许管理 desktop profile 的通道。
    // PATH 里的 dsh 会以「managed exclusively by the Electron application」拒绝。
    const entry = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'
    const exec = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
    const cmd = dshCommand([exec, entry, 'plugin'], exec, ['--expose-internals'])
    expect(cmd.file).toBe('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness')
    expect(cmd.args).toEqual(['--expose-internals', entry])
    // 没有它，同一个二进制会去起 GUI，`plugin` 子命令根本不执行。
    expect(cmd.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
    expect(cmd.cwd).toBeUndefined()
  })

  it('leaves the environment alone for an ordinary node CLI', () => {
    const cmd = dshCommand(['node', '/opt/dsh/lib/bin.js'], 'node', [])
    expect(cmd.env).toBeUndefined()
  })
})
