/** Settings-card form machinery: field parsing, staging, save/reset/discard, and host failure. */
import { describe, expect, it, vi } from 'vitest'
import {
  booleanField,
  CardForm,
  colorField,
  numberField,
  secretField,
  type FormScope,
} from './settings-form.ts'

interface Snapshot {
  status: string
  writable: boolean
  value?: Record<string, unknown>
  base?: unknown
  user?: unknown
}

function makeScope(initial: Partial<Snapshot> = {}): {
  scope: FormScope
  snapshot: () => Snapshot
  setMock: ReturnType<typeof vi.fn>
  unsetMock: ReturnType<typeof vi.fn>
  emit: (next: Partial<Snapshot>) => void
} {
  let snap: Snapshot = {
    status: 'ready',
    writable: true,
    value: { enabled: true, announce: false, color: '#112233', days: 30, token: 'stored' },
    base: { enabled: true, color: '#000000', days: 10 },
    user: { enabled: true, days: 30, token: 'stored' },
    ...initial,
  }
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  const setMock = vi.fn(async (field: string, value: unknown) => {
    if (!snap.writable) return false
    snap = {
      ...snap,
      value: { ...(snap.value ?? {}), [field]: value },
      user: { ...((snap.user as Record<string, unknown> | undefined) ?? {}), [field]: value },
    }
    notify()
    return true
  })
  const unsetMock = vi.fn(async (field: string) => {
    if (!snap.writable) return false
    const user = { ...((snap.user as Record<string, unknown> | undefined) ?? {}) }
    delete user[field]
    const value = { ...(snap.value ?? {}) }
    delete value[field]
    snap = { ...snap, user, value }
    notify()
    return true
  })
  const scope: FormScope = {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snap,
    set: setMock,
    unset: unsetMock,
  }
  return {
    scope,
    snapshot: () => snap,
    setMock,
    unsetMock,
    emit: (next) => { snap = { ...snap, ...next }; notify() },
  }
}

const SPECS = [
  booleanField('enabled'),
  booleanField('announce'),
  colorField('color'),
  numberField('days', { min: 0, max: 365 }),
  secretField('token'),
]

describe('field specs', () => {
  it('booleanField formats and parses booleans only', () => {
    const spec = booleanField('flag')
    expect(spec.format(true)).toBe('true')
    expect(spec.format(false)).toBe('false')
    expect(spec.format('x')).toBe('')
    expect(spec.parse('true')).toEqual({ kind: 'set', value: true })
    expect(spec.parse('false')).toEqual({ kind: 'set', value: false })
    expect(spec.parse('yes')).toBeUndefined()
  })

  it('colorField accepts only #rrggbb values', () => {
    const spec = colorField('color')
    expect(spec.format('#a1b2c3')).toBe('#a1b2c3')
    expect(spec.format('red')).toBe('')
    expect(spec.parse('#a1b2c3')).toEqual({ kind: 'set', value: '#a1b2c3' })
    expect(spec.parse('red')).toBeUndefined()
  })

  it('secretField never echoes a stored token and trims drafts', () => {
    const spec = secretField('token')
    expect(spec.format('anything')).toBe('')
    expect(spec.parse('  ')).toBeUndefined()
    expect(spec.parse('  ghp_12345678  ')).toEqual({ kind: 'set', value: 'ghp_12345678' })
    expect(spec.parse('bad token')).toBeUndefined()
  })

  it('numberField formats numbers, truncates fractions, and enforces bounds', () => {
    const spec = numberField('days', { min: 1, max: 10 })
    expect(spec.format(5)).toBe('5')
    expect(spec.format(Number.NaN)).toBe('')
    expect(spec.format('5')).toBe('')
    expect(spec.parse('5.9')).toEqual({ kind: 'set', value: 5 })
    expect(spec.parse(' 10 ')).toEqual({ kind: 'set', value: 10 })
    expect(spec.parse('0')).toBeUndefined()
    expect(spec.parse('11')).toBeUndefined()
    expect(spec.parse('abc')).toBeUndefined()
    expect(numberField('ratio', { integer: false }).parse('1.5')).toEqual({ kind: 'set', value: 1.5 })
  })
})

describe('CardForm', () => {
  it('projects shell/field state and publishes edits through the bound snapshot store', () => {
    const { scope } = makeScope()
    const form = new CardForm(scope, SPECS)
    const store = form.bind(() => ({ shell: form.shell(), enabled: form.field('enabled') }))
    expect(store.getSnapshot()).toEqual({
      shell: { available: true, exposed: true, writable: true, dirty: false, invalid: false, saving: false, failed: false },
      enabled: { text: 'true', overridden: true, invalid: false },
    })
    expect(form.field('announce')).toEqual({ text: 'false', overridden: false, invalid: false })
    expect(form.field('token')).toEqual({ text: '', overridden: true, invalid: false })

    form.actions().edit('enabled', 'false')
    expect(store.getSnapshot()).toMatchObject({
      shell: { dirty: true, invalid: false },
      enabled: { text: 'false', overridden: true, invalid: false },
    })
    expect(form.plan().map((item) => item.field)).toEqual(['enabled'])
  })

  it('saves valid staged changes, clears staged state, and reports failures from the host', async () => {
    const { scope, setMock } = makeScope()
    const form = new CardForm(scope, SPECS)
    const actions = form.actions()
    actions.edit('enabled', 'false')
    actions.edit('days', '45')
    actions.edit('color', '#abcdef')
    actions.edit('token', 'ghp_12345678')
    expect(form.shell().dirty).toBe(true)
    expect(form.shell().invalid).toBe(false)
    expect(form.plan()).toHaveLength(4)
    await form.save()
    expect(setMock).toHaveBeenCalledTimes(4)
    expect(form.shell()).toMatchObject({ dirty: false, failed: false, saving: false })
    expect(form.field('enabled')).toMatchObject({ text: 'false', overridden: true })
    expect(form.field('days').text).toBe('45')
    expect(form.field('color').text).toBe('#abcdef')

    // Invalid edit blocks save entirely.
    actions.edit('color', 'not-a-color')
    expect(form.shell()).toMatchObject({ dirty: true, invalid: true })
    await form.save()
    expect(setMock).toHaveBeenCalledTimes(4)
    actions.discard()
    expect(form.shell()).toMatchObject({ dirty: false, invalid: false })
  })

  it('resets an override through unset and marks failure when a write does not land', async () => {
    const { scope, unsetMock, emit } = makeScope()
    const form = new CardForm(scope, SPECS)
    const actions = form.actions()
    actions.resetField('enabled')
    expect(form.field('enabled')).toMatchObject({ overridden: false })
    await form.save()
    expect(unsetMock).toHaveBeenCalledWith('enabled')
    expect(form.shell().dirty).toBe(false)

    // Host says success but does not update the accepted snapshot → failed save.
    emit({ status: 'ready', writable: true, user: {} })
    const failingScope = makeScope({ user: { enabled: true } })
    failingScope.setMock.mockImplementation(async () => true)
    const failing = new CardForm(failingScope.scope, SPECS)
    failing.actions().edit('enabled', 'false')
    await failing.save()
    expect(failing.shell()).toMatchObject({ dirty: true, failed: true })
    failing.actions().discard()
    expect(failing.shell()).toMatchObject({ dirty: false, failed: false })
  })

  it('resets saving and marks failed when a write throws, keeping the draft for retry', async () => {
    const { scope, setMock } = makeScope()
    const form = new CardForm(scope, SPECS)
    form.actions().edit('enabled', 'false')
    setMock.mockRejectedValueOnce(new Error('transport failed'))
    await expect(form.save()).resolves.toBeUndefined()
    expect(form.shell()).toMatchObject({ dirty: true, failed: true, saving: false })
    // 重试仍使用保留的草稿并成功落盘。
    await form.save()
    expect(form.shell()).toMatchObject({ dirty: false, failed: false, saving: false })
    expect(form.field('enabled')).toMatchObject({ text: 'false', overridden: true })
  })

  it('unsubscribes from the scope when disposed', () => {
    const unsubscribe = vi.fn()
    const scope: FormScope = {
      subscribe: () => unsubscribe,
      getSnapshot: () => ({ status: 'ready', writable: true, value: {}, base: {}, user: {} }),
      set: async () => true,
      unset: async () => true,
    }
    const form = new CardForm(scope, SPECS)
    form.dispose()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('reports loading/unavailable/unexposed scopes and ignores discard when clean', () => {
    const loading = makeScope({ status: 'loading' })
    const loadingForm = new CardForm(loading.scope, SPECS)
    expect(loadingForm.shell()).toMatchObject({ available: false, exposed: false })
    loading.emit({ status: 'error', writable: false })
    expect(loadingForm.shell()).toMatchObject({ available: true, exposed: false, writable: false })

    const { scope } = makeScope()
    const form = new CardForm(scope, SPECS)
    const before = form.shell()
    form.actions().discard()
    expect(form.shell()).toEqual(before)
    expect(form.shell().failed).toBe(false)
  })
})
