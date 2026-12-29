// @vitest-environment jsdom
/** Plugin settings card: controller wiring, version/update UI, and form field rendering. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SKILL_HUB_API, type UpdateApplyResponse, type UpdateCheckResponse } from '../protocol.ts'
import { tt } from './helpers.ts'
import type { FormScope } from './settings-form.ts'
import { SkillHubSettingsCard, SkillHubSettingsCardController, type SkillHubSettingsCardProps, type SkillHubSettingsState } from './SkillHubSettingsCard.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const READY_STATE: SkillHubSettingsState = {
  available: true,
  exposed: true,
  writable: true,
  dirty: false,
  invalid: false,
  saving: false,
  failed: false,
  enabled: { text: 'true', overridden: true, invalid: false },
  announceToAgent: { text: 'true', overridden: false, invalid: false },
  dotModelColor: { text: '', overridden: false, invalid: false },
  dotUserColor: { text: '', overridden: false, invalid: false },
  showUseCount: { text: 'true', overridden: false, invalid: false },
  showUseTime: { text: 'true', overridden: false, invalid: false },
  showGroupSummary: { text: 'true', overridden: false, invalid: false },
  statsWindowDays: { text: '30', overridden: true, invalid: false },
  statsScanMinutes: { text: '5', overridden: false, invalid: false },
  githubToken: { text: '', overridden: false, invalid: false },
}

function makeScope(): { scope: FormScope; user: Record<string, unknown>; value: Record<string, unknown> } {
  const listeners = new Set<() => void>()
  const snap = {
    status: 'ready',
    writable: true,
    value: { enabled: true, announceToAgent: true, statsWindowDays: 30, statsScanMinutes: 5 } as Record<string, unknown>,
    base: { enabled: true, statsWindowDays: 30, statsScanMinutes: 5 } as Record<string, unknown>,
    user: { enabled: true, statsWindowDays: 30 } as Record<string, unknown>,
  }
  const notify = (): void => { for (const listener of listeners) listener() }
  const scope: FormScope = {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snap,
    async set(field, value) {
      snap.value[field] = value
      snap.user[field] = value
      notify()
      return true
    },
    async unset(field) {
      delete snap.value[field]
      delete snap.user[field]
      notify()
      return true
    },
  }
  return { scope, user: snap.user, value: snap.value }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

describe('SkillHubSettingsCardController', () => {
  it('builds the projected store and writes edits through the settings scope', async () => {
    const { scope, user } = makeScope()
    const controller = new SkillHubSettingsCardController(scope)
    const face = controller.inject()
    expect(face.hooks.skillHubSettingsCard.getSnapshot()).toMatchObject({
      enabled: { text: 'true', overridden: true },
      statsWindowDays: { text: '30', overridden: true },
      available: true,
      dirty: false,
    })
    face.edit('enabled', 'false')
    expect(face.hooks.skillHubSettingsCard.getSnapshot()).toMatchObject({ dirty: true })
    face.save()
    await flush()
    expect(user.enabled).toBe(false)
    expect(face.hooks.skillHubSettingsCard.getSnapshot().dirty).toBe(false)
    face.resetField('enabled')
    expect(face.hooks.skillHubSettingsCard.getSnapshot().enabled).toMatchObject({ overridden: false })
    face.discard()
    expect(face.hooks.skillHubSettingsCard.getSnapshot().dirty).toBe(false)
  })
})

describe('SkillHubSettingsCard', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    vi.unstubAllGlobals()
    if (root !== undefined) act(() => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
  })

  function mount(overrides: Partial<SkillHubSettingsCardProps> = {}): {
    dom: HTMLDivElement
    props: SkillHubSettingsCardProps
  } {
    const props = {
      t: (key: string) => key,
      useSkillHubSettingsCard: <T,>(selector: (snapshot: SkillHubSettingsState) => T): T => selector(READY_STATE),
      save: vi.fn(),
      discard: vi.fn(),
      edit: vi.fn(),
      resetField: vi.fn(),
      ...overrides,
    } as unknown as SkillHubSettingsCardProps
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root?.render(createElement(SkillHubSettingsCard, props)) })
    return { dom: container, props }
  }

  it('loads version + update status and offers one-click apply', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith(SKILL_HUB_API.config)) {
        return json({
          ok: true,
          pluginVersion: '0.3.42',
          config: {},
          saved: {},
          githubTokenSet: false,
        })
      }
      if (url.endsWith(SKILL_HUB_API.update)) {
        return json({
          ok: true,
          currentVersion: '0.3.42',
          latestVersion: '0.3.43',
          updateAvailable: true,
          url: 'https://example.test/release',
        } satisfies UpdateCheckResponse)
      }
      if (url.endsWith(SKILL_HUB_API.updateApply)) {
        expect(JSON.parse(String(init?.body))).toEqual({ version: '0.3.43' })
        return json({ ok: true, appliedVersion: '0.3.43', restartRequired: true, installKind: 'profile' } satisfies UpdateApplyResponse)
      }
      throw new Error('unexpected route: ' + url)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { dom, props } = mount()
    await flush()
    expect(dom.textContent).toContain('v0.3.42')
    expect(dom.textContent).toContain(tt('update.newVersion', { version: '0.3.43' }))
    const apply = [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === tt('update.apply'))
    expect(apply).toBeDefined()
    await act(async () => { apply?.click() })
    await flush()
    expect(dom.textContent).toContain(tt('update.pendingRestart', { version: '0.3.43' }))
    expect(props.save).not.toHaveBeenCalled()
  })

  it('expands to render all staged fields and wires save/discard/edit/reset', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ ok: false, error: 'offline' }, 500)))
    const { dom, props } = mount({})

    const header = dom.querySelector<HTMLElement>('[role="button"][aria-expanded]')!
    act(() => { header.click() })
    expect(dom.querySelector('#skill-hub-dot-model-color')).not.toBeNull()
    expect(dom.querySelector('#skill-hub-github-token')).not.toBeNull()
    const switches = [...dom.querySelectorAll<HTMLButtonElement>('button[role="switch"]')]
    expect(switches.length).toBeGreaterThan(0)
    act(() => { switches[0]?.click() })
    expect(props.edit).toHaveBeenCalledWith('enabled', 'false')

    const reset = [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'settings.reset')
    expect(reset).toBeDefined()
    act(() => { reset?.click() })
    expect(props.resetField).toHaveBeenCalled()

    const discard = [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'settings.discard')
    const save = [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'settings.save')
    expect(save?.disabled).toBe(true)
    expect(discard?.disabled).toBe(true)
  })

  it('surfaces an apply-update rejection as a failure badge', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith(SKILL_HUB_API.config)) {
        return json({ ok: true, pluginVersion: '0.3.42', config: {}, saved: {}, githubTokenSet: false })
      }
      if (url.endsWith(SKILL_HUB_API.update)) {
        return json({ ok: true, currentVersion: '0.3.42', latestVersion: '0.3.43', updateAvailable: true, url: null })
      }
      throw new Error('network down')
    }))
    const { dom } = mount()
    await flush()
    const apply = [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === tt('update.apply'))
    await act(async () => { apply?.click() })
    await flush()
    expect(dom.textContent).toContain(tt('update.applyFailed'))
  })
})
