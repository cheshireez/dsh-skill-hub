// @vitest-environment jsdom
/**
 * Market-flow regression tests: stale async responses must not overwrite the
 * newest dialog/search/scan state, and a double-clicked import starts one job.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { SkillHubApi } from '../../api.ts'
import { useMarketFlow } from './useMarketFlow.ts'
import type { FlowNotices } from './shared.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function notices(): FlowNotices {
  return { fail: vi.fn(), clearFail: vi.fn(), succeed: vi.fn(), setTagBusy: vi.fn(), setBatchBusy: vi.fn() }
}

function mockApi() {
  return {
    market: vi.fn(async () => ({ ok: true, repos: [] })),
    marketSourceVersions: vi.fn(),
    searchSkillsSh: vi.fn(),
    repoDiscover: vi.fn(),
    repoImport: vi.fn(),
    repoImportProgress: vi.fn(),
    repoImportCancel: vi.fn(),
    addMarketSource: vi.fn(),
    setMarketSourceRef: vi.fn(),
    marketCheck: vi.fn(),
    syncSource: vi.fn(),
    marketSync: vi.fn(),
    installSkillsShSkill: vi.fn(),
  }
}

type Harness = { current: ReturnType<typeof useMarketFlow> }

function renderFlow(api: ReturnType<typeof mockApi>, flowNotices = notices()): {
  result: Harness
  unmount: () => void
} {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  const result: Harness = { current: undefined as unknown as ReturnType<typeof useMarketFlow> }
  const noop = async (): Promise<void> => {}
  const sourceCheck = {}
  function Probe(): null {
    result.current = useMarketFlow(api as unknown as SkillHubApi, flowNotices, noop, noop, noop, noop, sourceCheck)
    return null
  }
  act(() => { root.render(<Probe />) })
  return {
    result,
    unmount: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

describe('useMarketFlow async races', () => {
  let harness: ReturnType<typeof renderFlow> | undefined
  afterEach(() => {
    harness?.unmount()
    harness = undefined
  })

  it('keeps the newest version dialog when an older request resolves later', async () => {
    const api = mockApi()
    let resolveA!: (value: { repo: string; current?: string; releases: string[]; branches: string[] }) => void
    const pendingA = new Promise<Parameters<typeof resolveA>[0]>((resolve) => { resolveA = resolve })
    ;(api.marketSourceVersions as Mock)
      .mockReturnValueOnce(pendingA)
      .mockResolvedValueOnce({ repo: 'b', current: 'main', releases: ['v2'], branches: ['main'] })
    harness = renderFlow(api)

    let first: Promise<void> | undefined
    act(() => { first = harness!.result.current.openVersionDialog('a') })
    await act(async () => { await harness!.result.current.openVersionDialog('b') })
    expect(harness.result.current.versionDialog).toMatchObject({ repo: 'b', loading: false, releases: ['v2'] })

    await act(async () => { resolveA({ repo: 'a', current: 'old', releases: ['v1'], branches: [] }); await first })
    expect(harness.result.current.versionDialog).toMatchObject({ repo: 'b', releases: ['v2'] })
  })

  it('ignores an older skills.sh search response after a newer query starts', async () => {
    const api = mockApi()
    let resolveFirst!: (value: { ok: true; skills: Array<{ source: string; skillId: string; name: string }> }) => void
    const firstResult = new Promise<Parameters<typeof resolveFirst>[0]>((resolve) => { resolveFirst = resolve })
    ;(api.searchSkillsSh as Mock)
      .mockReturnValueOnce(firstResult)
      .mockResolvedValueOnce({ ok: true, skills: [{ source: 'x/y', skillId: 'beta', name: 'beta' }] })
    harness = renderFlow(api)

    act(() => { harness!.result.current.setSkillsShQuery('first') })
    let firstRun: Promise<void> | undefined
    act(() => { firstRun = harness!.result.current.runSkillsShSearch() })
    act(() => { harness!.result.current.setSkillsShQuery('second') })
    await act(async () => { await harness!.result.current.runSkillsShSearch() })
    expect(harness.result.current.skillsShState).toMatchObject({
      status: 'ready',
      skills: [{ source: 'x/y', skillId: 'beta', name: 'beta' }],
    })

    await act(async () => {
      resolveFirst({ ok: true, skills: [{ source: 'x/y', skillId: 'alpha', name: 'alpha' }] })
      await firstRun
    })
    expect(harness.result.current.skillsShState).toMatchObject({
      status: 'ready',
      skills: [{ source: 'x/y', skillId: 'beta', name: 'beta' }],
    })
  })

  it('keeps the newest repo scan when an older scan resolves later', async () => {
    const api = mockApi()
    let resolveA!: (value: { ok: true; repo: string; ref: string; entries: [] }) => void
    const pendingA = new Promise<Parameters<typeof resolveA>[0]>((resolve) => { resolveA = resolve })
    ;(api.repoDiscover as Mock)
      .mockReturnValueOnce(pendingA)
      .mockResolvedValueOnce({ ok: true, repo: 'b', ref: 'v1.0.0', entries: [] })
    harness = renderFlow(api)

    let first: Promise<void> | undefined
    act(() => { first = harness!.result.current.scanRepo('a') })
    await act(async () => { await harness!.result.current.scanRepo('b') })
    expect(harness.result.current.repoDiscoverState).toMatchObject({ status: 'ready', data: { repo: 'b' } })

    await act(async () => { resolveA({ ok: true, repo: 'a', ref: 'v1.0.0', entries: [] }); await first })
    expect(harness.result.current.repoDiscoverState).toMatchObject({ status: 'ready', data: { repo: 'b' } })
  })

  it('starts only one repo import for a double click', async () => {
    const api = mockApi()
    ;(api.repoDiscover as Mock).mockResolvedValue({ ok: true, repo: 'example/repo', ref: 'v1.0.0', entries: [] })
    ;(api.repoImport as Mock).mockReturnValue(new Promise(() => {}))
    harness = renderFlow(api)
    await act(async () => { await harness!.result.current.scanRepo('example/repo') })

    await act(async () => {
      void harness!.result.current.importRepo()
      void harness!.result.current.importRepo()
    })
    expect(api.repoImport).toHaveBeenCalledTimes(1)
    expect(harness.result.current.repoImporting).toBe(true)
  })
})
