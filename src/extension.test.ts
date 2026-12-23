import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSkillHubExtension, projectCatalog, SKILL_HUB_EXTENSION_VERSION, type SkillHubChange } from './extension.ts'
import type { CatalogResponse, CatalogSkill } from './protocol.ts'

function skill(name: string, overrides: Partial<CatalogSkill> = {}): CatalogSkill {
  return {
    name,
    description: name + ' description',
    invocation: { modelInvocable: true, userInvocable: true },
    provider: 'filesystem',
    writable: true,
    source: 'user-dsh',
    ...overrides,
  }
}

function catalog(skills: CatalogSkill[], overrides: Partial<CatalogResponse> = {}): CatalogResponse {
  return {
    ok: true,
    pluginVersion: '0.3.41',
    complete: true,
    skills,
    disabled: [],
    diagnostics: [],
    announcement: { skills: skills.length, chars: 10, approxTokens: 4, truncated: [] },
    ...overrides,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('projectCatalog', () => {
  it('projects only routing-relevant fields, drops UI-private fields, and sorts deterministically', () => {
    const projected = projectCatalog(catalog([
      skill('zeta', { note: 'private note', firstSeenAt: 123, addedAt: 1, updatedAt: 2, brandColor: '#fff', displayName: 'Zeta' }),
      skill('alpha', { workspace: '/ws/b', source: 'project-dsh', workspaceTitle: 'Beta' }),
      skill('alpha', { workspace: '/ws/a', source: 'project-dsh', workspaceTitle: 'Alpha' }),
    ]))
    expect(projected.complete).toBe(true)
    expect(projected.skills.map((entry) => entry.name + '@' + (entry.workspace ?? ''))).toEqual([
      'alpha@/ws/a',
      'alpha@/ws/b',
      'zeta@',
    ])
    const zeta = projected.skills[2]!
    expect(zeta).toMatchObject({ name: 'zeta', displayName: 'Zeta', description: 'zeta description' })
    expect('note' in zeta).toBe(false)
    expect('firstSeenAt' in zeta).toBe(false)
    expect('addedAt' in zeta).toBe(false)
    expect('brandColor' in zeta).toBe(false)
  })

  it('carries path, invocation state, and the hub pause flag', () => {
    const projected = projectCatalog(catalog([
      skill('paused', {
        path: '/skills/paused/SKILL.md',
        invocation: { modelInvocable: false, userInvocable: true },
        modelOverride: true,
        toggleable: true,
      }),
    ]))
    expect(projected.skills[0]).toMatchObject({
      path: '/skills/paused/SKILL.md',
      invocation: { modelInvocable: false, userInvocable: true },
      modelOverride: true,
      toggleable: true,
    })
  })
})

describe('createSkillHubExtension', () => {
  it('exposes contract version and caches snapshots, sharing concurrent loads', async () => {
    let calls = 0
    const ext = createSkillHubExtension(async () => {
      calls += 1
      return catalog([skill('alpha')])
    })
    expect(ext.version).toBe(SKILL_HUB_EXTENSION_VERSION)
    const [first, second] = await Promise.all([ext.snapshot(), ext.snapshot()])
    expect(calls).toBe(1)
    expect(first).toBe(second)
    expect(first).toMatchObject({ version: 1, revision: 1, complete: true })
    expect(first.skills.map((entry) => entry.name)).toEqual(['alpha'])
    await ext.snapshot()
    expect(calls).toBe(1)
    ext.dispose()
  })

  it('keeps the revision when invalidated content did not change and bumps it on real changes', async () => {
    let current = catalog([skill('alpha')])
    let calls = 0
    const ext = createSkillHubExtension(async () => {
      calls += 1
      return current
    })
    expect((await ext.snapshot()).revision).toBe(1)

    // No subscriber: invalidate only marks dirty, does not eagerly load.
    ext.invalidate()
    expect(calls).toBe(1)
    const same = await ext.snapshot()
    expect(calls).toBe(2)
    expect(same.revision).toBe(1)

    current = catalog([skill('alpha', {
      invocation: { modelInvocable: false, userInvocable: true },
      modelOverride: true,
    })])
    ext.invalidate()
    const changed = await ext.snapshot()
    expect(changed.revision).toBe(2)
    expect(changed.skills[0]).toMatchObject({ modelOverride: true, invocation: { modelInvocable: false } })
    ext.dispose()
  })

  it('ignores UI-only changes when deciding whether the catalog changed', async () => {
    let current = catalog([skill('alpha', { note: 'old', firstSeenAt: 1 })])
    const events: SkillHubChange[] = []
    const ext = createSkillHubExtension(async () => current)
    expect((await ext.snapshot()).revision).toBe(1)
    const off = ext.subscribe((change) => events.push(change))

    // Only personal note / firstSeenAt / display metadata changed: routing state is identical.
    current = catalog([skill('alpha', { note: 'new', firstSeenAt: 999, brandColor: '#000' })])
    ext.invalidate()
    expect((await ext.snapshot()).revision).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(events).toEqual([])
    off()
    ext.dispose()
  })

  it('notifies subscribers on real changes, coalesces invalidations, and isolates listener errors', async () => {
    let current = catalog([skill('alpha')])
    const errors: unknown[] = []
    const seen: number[] = []
    const ext = createSkillHubExtension(async () => current, { onError: (error) => { errors.push(error) } })
    await ext.snapshot()
    const offBad = ext.subscribe(() => { throw new Error('bad listener') })
    const off = ext.subscribe((change) => { seen.push(change.revision) })

    current = catalog([skill('alpha'), skill('beta')])
    ext.invalidate()
    ext.invalidate()
    ext.invalidate()
    await vi.waitFor(() => { expect(seen).toEqual([2]) })
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('bad listener')
    offBad()

    // Unchanged invalidation does not notify again.
    ext.invalidate()
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(seen).toEqual([2])

    // Unsubscribed listeners stop receiving changes.
    off()
    current = catalog([skill('gamma')])
    ext.invalidate()
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(seen).toEqual([2])
    ext.dispose()
  })

  it('delivers an initial snapshot to a subscriber even before snapshot() is called', async () => {
    const ext = createSkillHubExtension(async () => catalog([skill('alpha')]))
    const events: SkillHubChange[] = []
    const off = ext.subscribe((change) => events.push(change))
    await vi.waitFor(() => { expect(events).toHaveLength(1) })
    expect(events[0]).toMatchObject({ version: 1, revision: 1 })
    expect(events[0]?.snapshot.skills.map((entry) => entry.name)).toEqual(['alpha'])
    off()
    ext.dispose()
  })

  it('rebuilds again when invalidated while a refresh is in flight', async () => {
    let current = catalog([skill('alpha')])
    let calls = 0
    let started = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const ext = createSkillHubExtension(async () => {
      calls += 1
      const result = current
      if (calls === 1) {
        started = true
        await gate
      }
      return result
    })
    const pending = ext.snapshot()
    await vi.waitFor(() => { expect(started).toBe(true) })
    current = catalog([skill('beta')])
    ext.invalidate()
    release()
    const snap = await pending
    expect(calls).toBe(2)
    expect(snap.skills.map((entry) => entry.name)).toEqual(['beta'])
    expect(snap.revision).toBe(2)
    ext.dispose()
  })

  it('propagates load failures and recovers on the next snapshot', async () => {
    let fail = true
    let calls = 0
    const ext = createSkillHubExtension(async () => {
      calls += 1
      if (fail) throw new Error('boom')
      return catalog([skill('alpha')])
    })
    await expect(ext.snapshot()).rejects.toThrow('boom')
    fail = false
    expect((await ext.snapshot()).revision).toBe(1)
    expect(calls).toBe(2)
    ext.dispose()
    await expect(ext.snapshot()).rejects.toThrow(/disposed/)
  })
})
