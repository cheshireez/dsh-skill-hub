// @vitest-environment jsdom
/**
 * Skill detail page: personal note editor (save / clear / ⌘Enter / error),
 * invocation dots, source card actions, and the hub-disabled re-enable path.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tt } from '../helpers.ts'
import type { SkillDetail, SourceCheckResult, SourcesResponse } from '../../protocol.ts'
import { SkillDetailView, type SkillDetailViewProps } from './SkillDetailView.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const DETAIL: SkillDetail = {
  name: 'demo-skill',
  description: 'demo description',
  invocation: { modelInvocable: true, userInvocable: true },
  provider: 'filesystem',
  source: 'user-dsh',
  path: '/skills/demo-skill/SKILL.md',
  addedAt: 1000,
  updatedAt: 2000,
  note: 'existing note',
  content: '# Demo\n\nBody text',
}

const SOURCES: SourcesResponse = {
  ok: true,
  sources: [{
    repo: 'owner/repo',
    url: 'https://github.com/owner/repo',
    ref: 'main',
    commitSha: 'abcdef1234567890',
    skills: ['demo-skill'],
    installedAt: 1,
    checkedAt: 2,
  } as unknown as SourcesResponse['sources'][number]],
  origins: {},
  collections: [],
  trash: [],
}

const CHECK: SourceCheckResult = {
  repo: 'owner/repo',
  changed: true,
  commitSha: 'fedcba9876543210',
  updated: [],
  deleted: ['demo-skill'],
}

function textButton(dom: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === text)
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  act(() => {
    setter?.call(textarea, value)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

describe('SkillDetailView', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    if (root !== undefined) act(() => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
  })

  function mount(overrides: Partial<SkillDetailViewProps> = {}): {
    dom: HTMLDivElement
    props: SkillDetailViewProps
    rerender: (next: Partial<SkillDetailViewProps>) => void
  } {
    const props: SkillDetailViewProps = {
      detail: DETAIL,
      hubConfig: null,
      uses: new Map(),
      groupsState: null,
      sourcesState: null,
      sourceCheck: {},
      checkingSource: null,
      syncingSource: null,
      onBack: vi.fn(),
      onSaveNote: vi.fn(async () => undefined),
      onCheck: vi.fn(),
      onSync: vi.fn(),
      onFollowDelete: vi.fn(),
      ...overrides,
    }
    if (container === undefined) {
      container = document.createElement('div')
      document.body.appendChild(container)
      root = createRoot(container)
    }
    const currentRoot = root!
    act(() => { currentRoot.render(createElement(SkillDetailView, props)) })
    return {
      dom: container!,
      props,
      rerender: (next) => {
        Object.assign(props, next)
        act(() => { currentRoot.render(createElement(SkillDetailView, { ...props })) })
      },
    }
  }

  it('saves a changed note, shows the saved status, and resets the draft only on skill switch', async () => {
    const { dom, props, rerender } = mount()
    const textarea = dom.querySelector<HTMLTextAreaElement>('#skill-hub-note')!
    expect(textarea.value).toBe('existing note')
    const save = textButton(dom, tt('detail.noteSave'))!
    expect(save.disabled).toBe(true)

    setTextarea(textarea, 'updated note')
    expect(save.disabled).toBe(false)
    act(() => { save.click() })
    expect(props.onSaveNote).toHaveBeenCalledWith('updated note')
    await flush()
    expect(dom.querySelector('[role="status"]')?.textContent).toBe(tt('detail.noteSaved'))
    expect(dom.querySelector('[role="alert"]')).toBeNull()

    // Parent writes the saved note back: same skill name must keep the draft + saved badge.
    rerender({ detail: { ...DETAIL, note: 'updated note' } })
    expect(dom.querySelector<HTMLTextAreaElement>('#skill-hub-note')?.value).toBe('updated note')
    expect(textButton(dom, tt('detail.noteSave'))?.disabled).toBe(true)
    expect(dom.querySelector('[role="status"]')?.textContent).toBe(tt('detail.noteSaved'))

    // Switching skills resets draft + saved badge.
    rerender({ detail: { ...DETAIL, name: 'other-skill', note: 'other' } })
    expect(dom.querySelector<HTMLTextAreaElement>('#skill-hub-note')?.value).toBe('other')
    expect(dom.querySelector('[role="status"]')).toBeNull()
  })

  it('surfaces save failures inline and clears them on the next edit', async () => {
    const onSaveNote = vi.fn(async () => 'disk is read-only')
    const { dom } = mount({ onSaveNote })
    const textarea = dom.querySelector<HTMLTextAreaElement>('#skill-hub-note')!
    setTextarea(textarea, 'will fail')
    act(() => { textButton(dom, tt('detail.noteSave'))?.click() })
    await flush()
    expect(dom.querySelector('[role="alert"]')?.textContent).toBe('disk is read-only')
    expect(dom.querySelector('[role="status"]')).toBeNull()
    setTextarea(textarea, 'try again')
    expect(dom.querySelector('[role="alert"]')).toBeNull()
  })

  it('saves on Meta/Ctrl+Enter and supports clearing a note to an empty string', async () => {
    const onSaveNote = vi.fn(async () => undefined)
    const { dom } = mount({ onSaveNote })
    const textarea = dom.querySelector<HTMLTextAreaElement>('#skill-hub-note')!
    setTextarea(textarea, '')
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    })
    expect(onSaveNote).toHaveBeenCalledWith('')
    await flush()

    setTextarea(textarea, 'via ctrl')
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })
    expect(onSaveNote).toHaveBeenLastCalledWith('via ctrl')
    await flush()
  })

  it('renders the source card, supports re-enable, and hides sync while hub-disabled', () => {
    const onEnable = vi.fn()
    const onCheck = vi.fn()
    const onSync = vi.fn()
    const onFollowDelete = vi.fn()
    const { dom, rerender, props } = mount({
      detail: { ...DETAIL, invocation: { modelInvocable: false, userInvocable: true } },
      disabled: true,
      onEnable,
      sourcesState: SOURCES,
      sourceCheck: { 'owner/repo': CHECK },
      onCheck,
      onSync,
      onFollowDelete,
    })
    expect(dom.querySelector('a')?.getAttribute('href')).toBe('https://github.com/owner/repo')
    expect(dom.textContent).toContain('owner/repo')
    const enable = dom.querySelector<HTMLButtonElement>('button[role="switch"]')
    expect(enable).not.toBeNull()
    act(() => { enable?.click() })
    expect(onEnable).toHaveBeenCalledTimes(1)
    act(() => { textButton(dom, tt('source.check'))?.click() })
    expect(onCheck).toHaveBeenCalledWith('owner/repo')
    expect(textButton(dom, tt('source.sync'))).toBeUndefined()
    expect(textButton(dom, tt('source.followDelete'))).toBeUndefined()

    rerender({ disabled: false })
    expect(textButton(dom, tt('source.sync'))).toBeDefined()
    act(() => { textButton(dom, tt('source.sync'))?.click() })
    expect(onSync).toHaveBeenCalledWith('owner/repo', ['demo-skill'])
    act(() => { textButton(dom, tt('source.followDelete'))?.click() })
    expect(onFollowDelete).toHaveBeenCalledWith('owner/repo', ['demo-skill'])
    expect(props.onSaveNote).not.toHaveBeenCalled()
  })

  it('shows the private hint when the skill is not tracked by any source', () => {
    const { dom } = mount({ sourcesState: null })
    expect(dom.textContent).toContain(tt('source.private'))
    expect(dom.querySelector('pre')?.textContent).toContain('# Demo')
  })
})
