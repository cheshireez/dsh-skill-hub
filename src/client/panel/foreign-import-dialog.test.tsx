// @vitest-environment jsdom
/** Foreign-skill import dialog: listing, selection gating, import payload, partial failures. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tt } from '../helpers.ts'
import type { SkillHubApi } from '../api.ts'
import type { ForeignImportResponse, ForeignListResponse } from '../../protocol.ts'
import { ForeignImportDialog, type ForeignImportDialogProps } from './ForeignImportDialog.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const LIST: ForeignListResponse = {
  ok: true,
  roots: [],
  projectRoots: [],
  skills: [
    {
      name: 'fresh-skill',
      description: 'from Claude',
      agent: 'claude',
      path: '/claude/fresh-skill/SKILL.md',
      kind: 'directory',
      existing: false,
      scope: 'user',
      alsoIn: ['codex'],
    },
    {
      name: 'project-skill',
      description: 'project scoped',
      agent: 'cursor',
      path: '/proj/.cursor/skills/project-skill/SKILL.md',
      kind: 'directory',
      existing: false,
      scope: 'project',
      projectRoot: '/work/proj',
    },
    {
      name: 'already-here',
      description: 'local copy exists',
      agent: 'codex',
      path: '/codex/already-here/SKILL.md',
      kind: 'flat',
      existing: true,
      scope: 'user',
    },
  ],
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

describe('ForeignImportDialog', () => {
  let root: Root | undefined
  let container: HTMLDivElement | undefined

  afterEach(() => {
    if (root !== undefined) act(() => { root?.unmount() })
    container?.remove()
    root = undefined
    container = undefined
  })

  function mount(api: SkillHubApi, overrides: Partial<ForeignImportDialogProps> = {}): {
    dom: HTMLDivElement
    props: ForeignImportDialogProps
  } {
    const props: ForeignImportDialogProps = {
      api,
      onClose: vi.fn(),
      onImported: vi.fn(),
      ...overrides,
    }
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root?.render(createElement(ForeignImportDialog, props)) })
    return { dom: container, props }
  }

  function checkboxes(dom: HTMLElement): HTMLInputElement[] {
    return [...dom.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  }

  function importButton(dom: HTMLElement): HTMLButtonElement {
    return [...dom.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.className.includes('primary'))!
  }

  it('lists foreign skills, disables existing ones, sends the selected payload, and closes on clean success', async () => {
    const listForeignSkills = vi.fn(async () => LIST)
    const importForeignSkills = vi.fn(async (items: unknown[]) => ({
      ok: true,
      imported: items.length > 1 ? ['fresh-skill', 'project-skill'] : ['fresh-skill'],
      replaced: [],
      skipped: [],
      failed: [],
    }) as ForeignImportResponse)
    const api = { listForeignSkills, importForeignSkills } as unknown as SkillHubApi
    const { dom, props } = mount(api)
    await flush()

    const boxes = checkboxes(dom)
    expect(boxes).toHaveLength(3)
    expect(boxes[2]?.disabled).toBe(true)
    expect(importButton(dom).disabled).toBe(true)
    expect(dom.textContent).toContain('fresh-skill')
    expect(dom.textContent).toContain('project-skill')

    act(() => { boxes[0]?.click() })
    act(() => { boxes[1]?.click() })
    expect(importButton(dom).disabled).toBe(false)
    await act(async () => { importButton(dom).click() })
    await flush()

    expect(importForeignSkills).toHaveBeenCalledWith([
      { agent: 'claude', name: 'fresh-skill', scope: 'user' },
      { agent: 'cursor', name: 'project-skill', scope: 'project', projectRoot: '/work/proj' },
    ])
    expect(props.onImported).toHaveBeenCalledWith(['fresh-skill', 'project-skill'], 0)
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the dialog open and reports failures/skips when an import is partial', async () => {
    const listForeignSkills = vi.fn(async () => LIST)
    const importForeignSkills = vi.fn(async () => ({
      ok: true,
      imported: ['fresh-skill'],
      replaced: ['old-placeholder'],
      skipped: [{ name: 'x', reason: 'symlink' }],
      failed: [{ name: 'project-skill', error: 'EACCES' }],
    }) as ForeignImportResponse)
    const api = { listForeignSkills, importForeignSkills } as unknown as SkillHubApi
    const { dom, props } = mount(api)
    await flush()
    act(() => { checkboxes(dom)[0]?.click() })
    await act(async () => { importButton(dom).click() })
    await flush()
    expect(props.onImported).toHaveBeenCalledWith(['fresh-skill'], 1)
    expect(props.onClose).not.toHaveBeenCalled()
    expect(dom.textContent).toContain('project-skill: EACCES')
    expect(dom.textContent).toContain(tt('foreign.skipped', { count: 1 }))
  })

  it('shows an empty state and surfaces list errors', async () => {
    const emptyApi = {
      listForeignSkills: vi.fn(async () => ({ ...LIST, skills: [] })),
      importForeignSkills: vi.fn(),
    } as unknown as SkillHubApi
    const { dom } = mount(emptyApi)
    await flush()
    expect(dom.textContent).toContain(tt('foreign.empty'))
    expect(checkboxes(dom)).toHaveLength(0)

    // A second mount in a fresh root keeps the test independent of the first.
    act(() => { root?.unmount() })
    container?.remove()
    const failing = {
      listForeignSkills: vi.fn(async () => { throw new Error('scan failed') }),
      importForeignSkills: vi.fn(),
    } as unknown as SkillHubApi
    const next = mount(failing)
    await flush()
    expect(next.dom.textContent).toContain('scan failed')
  })
})
