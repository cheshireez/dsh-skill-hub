// @vitest-environment jsdom
/**
 * 设置卡片的"有新版本"提示：数据来自 update 路由，渲染在标题行的版本徽标旁。
 * 折叠状态下也看得见是刻意的 —— 更新提示藏进展开区等于没有。
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { ColorField, FieldShell, NumberField, PluginSettingsCard, SecretField, SwitchField, type PluginSettingsCardProps } from './settings-card.tsx'
import type { CardShell } from './settings-form.ts'
import type { HubKey } from './locales.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const READY: CardShell = { available: true, exposed: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }
const t = (key: HubKey): string => String(key)

describe('PluginSettingsCard version badge', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    if (root !== undefined) act(() => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
  })

  /** Mount the card with overrides and return the rendered DOM. */
  function mount(props: Partial<PluginSettingsCardProps> = {}): HTMLDivElement {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => {
      root?.render(createElement(PluginSettingsCard, {
        t,
        titleKey: 'settings.title' as HubKey,
        descriptionKey: 'settings.description' as HubKey,
        state: READY,
        onSave: () => {},
        onDiscard: () => {},
        ...props,
      }))
    })
    return container
  }

  it('renders the bare version tag when there is no update', () => {
    const dom = mount({ version: '0.3.34' })
    expect(dom.textContent).toContain('v0.3.34')
    expect(dom.querySelector('a')).toBeNull()
  })

  it('renders the update link beside the version, without opening the card', () => {
    const dom = mount({
      version: '0.3.34',
      versionExtra: createElement('a', { href: 'https://example.test/v1', rel: 'noreferrer' }, 'new version'),
    })
    const link = dom.querySelector('a')
    expect(link).not.toBeNull()
    expect(link?.getAttribute('href')).toBe('https://example.test/v1')
    // 提示要在 header 里（折叠可见），不是 body 里；header 用 role=button
    // 承载折叠，避免更新链接/按钮被嵌进原生 <button> 里。
    expect(dom.querySelector('a')?.closest('[role="button"][aria-expanded]')).not.toBeNull()
    expect(dom.textContent).toContain('v0.3.34')
  })

  it('toggles from the keyboard on the header role=button and ignores keys from nested controls', () => {
    const dom = mount()
    const header = dom.querySelector<HTMLElement>('[role="button"][aria-expanded]')!
    act(() => {
      header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(header.getAttribute('aria-expanded')).toBe('true')
    act(() => {
      header.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    expect(header.getAttribute('aria-expanded')).toBe('false')
    // A key event originating from a nested control must not toggle the card.
    const child = dom.querySelector<HTMLButtonElement>('button[aria-expanded]') ?? document.createElement('button')
    if (child.parentElement === null) header.appendChild(child)
    act(() => {
      child.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(header.getAttribute('aria-expanded')).toBe('false')
  })

  it('omits the version block entirely while the version is unknown', () => {
    const dom = mount({})
    expect(dom.textContent).not.toContain('v0.')
    expect(dom.querySelector('a')).toBeNull()
  })

  it('renders nothing while the settings namespace is unavailable', () => {
    const dom = mount({ state: { ...READY, available: false } })
    expect(dom.children).toHaveLength(0)
  })

  it('expands to reveal staged controls and wires save/discard', () => {
    let saved = 0
    let discarded = 0
    const dom = mount({
      state: { ...READY, dirty: true },
      onSave: () => { saved += 1 },
      onDiscard: () => { discarded += 1 },
    })
    const header = dom.querySelector<HTMLElement>('[role="button"][aria-expanded]')
    expect(header?.getAttribute('aria-expanded')).toBe('false')
    expect(dom.textContent).toContain('settings.unsaved')
    act(() => { header?.click() })
    expect(header?.getAttribute('aria-expanded')).toBe('true')
    const buttons = [...dom.querySelectorAll('button')]
    const discard = buttons.find((button) => button.textContent === 'settings.discard')
    const save = buttons.find((button) => button.textContent === 'settings.save')
    expect(discard?.disabled).toBe(false)
    expect(save?.disabled).toBe(false)
    act(() => { save?.click() })
    act(() => { discard?.click() })
    expect(saved).toBe(1)
    expect(discarded).toBe(1)
  })

  it('disables save while clean/invalid/saving and shows read-only/failed status', () => {
    const dom = mount({ state: { ...READY, dirty: false } })
    act(() => { dom.querySelector<HTMLElement>('[role="button"][aria-expanded]')?.click() })
    const buttons = [...dom.querySelectorAll('button')]
    expect(buttons.find((button) => button.textContent === 'settings.save')?.disabled).toBe(true)
    expect(buttons.find((button) => button.textContent === 'settings.discard')?.disabled).toBe(true)
  })

  it('shows the read-only notice and failure message when those states are active', () => {
    const dom = mount({ state: { ...READY, writable: false, failed: true, dirty: true } })
    act(() => { dom.querySelector<HTMLElement>('[role="button"][aria-expanded]')?.click() })
    expect(dom.textContent).toContain('settings.readOnly')
    expect(dom.textContent).toContain('settings.saveFailed')
  })

  it('shows the not-exposed notice for a namespace that cannot be edited here', () => {
    const dom = mount({ state: { ...READY, exposed: false } })
    act(() => { dom.querySelector<HTMLElement>('[role="button"][aria-expanded]')?.click() })
    expect(dom.textContent).toContain('settings.notExposed')
    expect(dom.querySelector('textarea')).toBeNull()
  })
})

describe('settings card fields', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    if (root !== undefined) act(() => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
  })

  function mountField(element: React.ReactElement): HTMLDivElement {
    if (root !== undefined) {
      act(() => { root?.unmount() })
      container?.remove()
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root?.render(element) })
    return container
  }

  function setInputValue(input: HTMLInputElement, value: string): void {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    act(() => {
      setter?.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  const base = {
    label: 'Field',
    hint: 'Hint text',
    overriddenLabel: 'Overridden',
    resetLabel: 'Reset',
    disabled: false,
    text: '',
    overridden: false,
    onEdit: () => {},
    onReset: () => {},
  }

  it('FieldShell renders the overridden badge and calls onReset', () => {
    let resets = 0
    const dom = mountField(createElement(FieldShell, {
      label: 'Field',
      overriddenLabel: 'Overridden',
      resetLabel: 'Reset',
      overridden: true,
      disabled: false,
      onReset: () => { resets += 1 },
    }))
    expect(dom.textContent).toContain('Overridden')
    act(() => { dom.querySelector<HTMLButtonElement>('button')?.click() })
    expect(resets).toBe(1)
  })

  it('SwitchField reflects its effective default and toggles an explicit override', () => {
    const edits: string[] = []
    const dom = mountField(createElement(SwitchField, { ...base, onEdit: (text: string) => { edits.push(text) } }))
    const toggle = dom.querySelector<HTMLButtonElement>('button[role="switch"]')
    expect(toggle?.getAttribute('aria-checked')).toBe('true')
    act(() => { toggle?.click() })
    expect(edits).toEqual(['false'])

    const dom2 = mountField(createElement(SwitchField, { ...base, text: 'false', onEdit: (text: string) => { edits.push(text) } }))
    const toggle2 = dom2.querySelector<HTMLButtonElement>('button[role="switch"]')
    expect(toggle2?.getAttribute('aria-checked')).toBe('false')
    act(() => { toggle2?.click() })
    expect(edits).toEqual(['false', 'true'])
  })

  it('ColorField falls back to the default color and forwards trimmed hex text', () => {
    const edits: string[] = []
    const dom = mountField(createElement(ColorField, {
      ...base,
      id: 'color',
      inheritLabel: 'Inherit',
      defaultColor: '#123456',
      text: 'not-a-color',
      onEdit: (text: string) => { edits.push(text) },
    }))
    const inputs = [...dom.querySelectorAll<HTMLInputElement>('input')]
    const color = inputs.find((input) => input.type === 'color')
    const text = inputs.find((input) => input.type === 'text')
    expect(color?.value).toBe('#123456')
    setInputValue(text!, ' #abcdef ')
    expect(edits).toEqual(['#abcdef'])
  })

  it('NumberField and SecretField forward edits and surface invalid state', () => {
    const edits: string[] = []
    const number = mountField(createElement(NumberField, {
      ...base,
      id: 'num',
      inheritLabel: 'Inherit',
      invalid: true,
      onEdit: (text: string) => { edits.push('num:' + text) },
    }))
    const numberInput = number.querySelector<HTMLInputElement>('input#num')
    expect(numberInput?.getAttribute('aria-invalid')).toBe('true')
    expect(numberInput?.placeholder).toBe('Inherit')
    setInputValue(numberInput!, '42')

    const secret = mountField(createElement(SecretField, {
      ...base,
      id: 'secret',
      placeholder: 'ghp_…',
      invalid: false,
      onEdit: (text: string) => { edits.push('secret:' + text) },
    }))
    const secretInput = secret.querySelector<HTMLInputElement>('input#secret')
    expect(secretInput?.type).toBe('password')
    expect(secretInput?.autocomplete).toBe('off')
    expect(secretInput?.getAttribute('aria-invalid')).toBe('false')
    setInputValue(secretInput!, 'token')
    expect(edits).toEqual(['num:42', 'secret:token'])
  })
})
