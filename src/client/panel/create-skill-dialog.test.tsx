// @vitest-environment jsdom
/** Create-skill dialog: submit gating, root/workspace switch, messages, and close paths. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tt } from '../helpers.ts'
import { CreateSkillDialog, type CreateSkillDialogProps } from './CreateSkillDialog.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function setInput(input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = input instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
}

describe('CreateSkillDialog', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    if (root !== undefined) act(() => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
  })

  function mount(overrides: Partial<CreateSkillDialogProps> = {}): {
    dom: HTMLDivElement
    props: CreateSkillDialogProps
    rerender: (next: Partial<CreateSkillDialogProps>) => void
  } {
    const props: CreateSkillDialogProps = {
      name: '',
      desc: '',
      body: '',
      root: 'user-dsh',
      workspace: '',
      workspaces: [{ path: '/ws/demo', title: 'Demo' }],
      busy: false,
      message: null,
      onNameChange: vi.fn(),
      onDescChange: vi.fn(),
      onBodyChange: vi.fn(),
      onWorkspaceChange: vi.fn(),
      onRootChange: vi.fn(),
      onSubmit: vi.fn(),
      onClose: vi.fn(),
      ...overrides,
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root?.render(createElement(CreateSkillDialog, props)) })
    return {
      dom: container,
      props,
      rerender: (next) => {
        Object.assign(props, next)
        act(() => { root?.render(createElement(CreateSkillDialog, { ...props })) })
      },
    }
  }

  it('requires non-empty name, description, and body before allowing submit', () => {
    const { dom, props, rerender } = mount()
    const inputs = [...dom.querySelectorAll<HTMLInputElement>('input')]
    const textarea = dom.querySelector<HTMLTextAreaElement>('textarea')!
    const submit = dom.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(submit.disabled).toBe(true)
    setInput(inputs[0]!, '  new-skill ')
    setInput(inputs[1]!, 'desc')
    expect(submit.disabled).toBe(true)
    setInput(textarea, 'body')
    expect(props.onNameChange).toHaveBeenLastCalledWith('  new-skill ')
    expect(props.onDescChange).toHaveBeenCalledWith('desc')
    expect(props.onBodyChange).toHaveBeenCalledWith('body')
    rerender({ name: '  new-skill ', desc: 'desc', body: 'body' })
    expect(dom.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false)

    const form = dom.querySelector<HTMLFormElement>('form')!
    act(() => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(props.onSubmit).toHaveBeenCalledTimes(1)
  })

  it('switches between writable roots and registered workspaces', () => {
    const { dom, props } = mount()
    const select = dom.querySelector<HTMLSelectElement>('select')!
    expect([...select.options].map((option) => option.value)).toEqual(['user-dsh', 'user-agents', 'workspace:/ws/demo'])
    setInput(select, 'workspace:/ws/demo')
    expect(props.onWorkspaceChange).toHaveBeenCalledWith('/ws/demo')
    setInput(select, 'user-agents')
    expect(props.onWorkspaceChange).toHaveBeenLastCalledWith('')
    expect(props.onRootChange).toHaveBeenCalledWith('user-agents')
  })

  it('shows busy/message states and closes via cancel, Escape, or overlay click', () => {
    const { dom, props } = mount({
      name: 'n',
      desc: 'd',
      body: 'b',
      busy: true,
      message: { kind: 'error', text: 'name already exists' },
    })
    expect(dom.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true)
    expect(dom.querySelector<HTMLButtonElement>('button[type="submit"]')?.textContent).toBe(tt('form.busy'))
    expect(dom.textContent).toContain('name already exists')

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    })
    expect(props.onClose).toHaveBeenCalledTimes(1)

    const overlay = dom.querySelector<HTMLElement>('[class*="dialogOverlay"]')
    expect(overlay).not.toBeNull()
    act(() => { overlay?.click() })
    expect(props.onClose).toHaveBeenCalledTimes(2)
  })
})
