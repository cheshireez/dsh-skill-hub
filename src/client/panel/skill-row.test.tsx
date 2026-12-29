// @vitest-environment jsdom
/**
 * 行菜单的展开方向。面板主体 `.panelWide` 是 `overflow-y: auto` 的滚动容器，最后
 * 一行把菜单向下弹会被容器底边裁成一条边 —— 所以下方装不下、上方装得下时改向上弹。
 * 这里钉住三条边界：判定用的是滚动祖先而不是视口、上方也不够时保持向下、没有滚动
 * 祖先时退回视口判断。
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SkillRowImpl, shouldOpenMenuUpward } from './SkillRow.tsx'
import { SkillRows } from './SkillRows.tsx'
import { skillIdentityKey } from '../skill-identity.ts'
import type { CatalogSkill } from '../../protocol.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const EMPTY_RECT: DOMRect = {
  top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0,
  toJSON: () => ({}),
}

/** 给元素装一个固定的包围盒 —— jsdom 不排版，所有 rect 默认都是 0。 */
function withRect<T extends Element>(el: T, top: number, bottom: number): T {
  el.getBoundingClientRect = () => ({ ...EMPTY_RECT, top, bottom, height: bottom - top, y: top })
  return el
}

/** 造一个按钮（菜单的定位锚点），可挂到给定祖先下。 */
function makeAnchor(top: number, bottom: number, parent?: HTMLElement): HTMLElement {
  const anchor = withRect(document.createElement('span'), top, bottom)
  if (parent !== undefined) parent.append(anchor)
  return anchor
}

/** 造一个滚动祖先：overflow-y: auto + 固定可视高度。 */
function makeScroller(top: number, bottom: number, ...children: HTMLElement[]): HTMLElement {
  const el = withRect(document.createElement('div'), top, bottom)
  el.style.overflowY = 'auto'
  el.append(...children)
  document.body.append(el)
  return el
}

/** jsdom 的 innerHeight 是只读 getter，按用例覆盖。 */
function setViewportHeight(height: number): void {
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height })
}

afterEach(() => { document.body.replaceChildren() })

const SKILL: CatalogSkill = {
  name: 'hex-battle-sim',
  description: '战斗模拟',
  invocation: { modelInvocable: true, userInvocable: true },
  provider: 'filesystem',
  writable: true,
  source: 'user-dsh',
}

/** 渲染一行，把那颗 ⋯ 按钮的包围盒钉在给定位置（jsdom 不排版）。 */
function mountRow(anchorTop: number, anchorBottom: number): { root: Root; container: HTMLDivElement; button: HTMLButtonElement } {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(createElement(SkillRowImpl, {
      skill: SKILL,
      uses: new Map(),
      hubConfig: null,
      busyNames: new Set<string>(),
      editMode: false,
      tagBusy: false,
      duplicateNames: new Set<string>(),
      toggle: async () => {},
      openDetail: async () => {},
      requestDeleteSkill: () => {},
    }))
  })
  const button = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
  if (button === null) throw new Error('menu button not rendered')
  const anchor = button.parentElement
  if (anchor !== null) withRect(anchor, anchorTop, anchorBottom)
  return { root, container, button }
}

describe('SkillRow menu direction', () => {
  it('容器底部装不下时给菜单加上向上弹的类', () => {
    setViewportHeight(400)
    const { root, container, button } = mountRow(300, 360)
    act(() => { button.click() })
    const menu = container.querySelector('[role="menu"]')
    expect(menu?.className).toContain('menuUp')
    act(() => { root.unmount() })
  })

  it('空间够时不加向上弹的类', () => {
    setViewportHeight(1000)
    const { root, container, button } = mountRow(300, 340)
    act(() => { button.click() })
    const menu = container.querySelector('[role="menu"]')
    expect(menu?.className).not.toContain('menuUp')
    act(() => { root.unmount() })
  })
})

describe('SkillRow personal note badge', () => {
  it('marks a row with a note and exposes the full text on hover', () => {
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(SkillRowImpl, {
        skill: { ...SKILL, note: '先别删，等我对比完' },
        uses: new Map(),
        hubConfig: null,
        busyNames: new Set<string>(),
        editMode: false,
        tagBusy: false,
        duplicateNames: new Set<string>(),
        toggle: async () => {},
        openDetail: async () => {},
        requestDeleteSkill: () => {},
      }))
    })
    const badge = container.querySelector('[title="先别删，等我对比完"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).not.toBe('')
    act(() => { root.unmount() })
  })
})

describe('same-named rows from different workspaces', () => {
  it('keeps distinct React keys and only marks the busy row disabled', () => {
    const rowA: CatalogSkill = { ...SKILL, workspace: '/ws/a', source: 'project-dsh', toggleable: true, writable: false }
    const rowB: CatalogSkill = { ...SKILL, workspace: '/ws/b', source: 'project-dsh', toggleable: true, writable: false }
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() => {
      root.render(createElement(SkillRows, {
        skills: [rowA, rowB],
        rowProps: {
          uses: new Map(),
          hubConfig: null,
          busyNames: new Set([skillIdentityKey(rowA)]),
          editMode: false,
          tagBusy: false,
          duplicateNames: new Set<string>(),
          toggle: async () => {},
          openDetail: async () => {},
          requestDeleteSkill: () => {},
        },
      }))
    })
    try {
      expect(consoleError.mock.calls.some((args) => String(args[0]).includes('same key'))).toBe(false)
      const switches = container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')
      expect(switches).toHaveLength(2)
      expect(switches[0]?.disabled).toBe(true)
      expect(switches[1]?.disabled).toBe(false)
    } finally {
      consoleError.mockRestore()
      act(() => { root.unmount() })
    }
  })
})

describe('shouldOpenMenuUpward', () => {
  it('下方装得下时保持向下', () => {
    setViewportHeight(1000)
    expect(shouldOpenMenuUpward(makeAnchor(300, 340))).toBe(false)
  })

  it('下方装不下、上方装得下时向上', () => {
    setViewportHeight(400)
    // 视口底 400 − 按钮底 360 = 40px，远小于菜单高度；上方 300px 够。
    expect(shouldOpenMenuUpward(makeAnchor(300, 360))).toBe(true)
  })

  it('上下都装不下时保持向下 —— 向上弹只会顶出容器顶部', () => {
    setViewportHeight(200)
    expect(shouldOpenMenuUpward(makeAnchor(40, 120))).toBe(false)
  })

  it('优先用滚动祖先的边界，而不是视口', () => {
    // 视口足够高（向下装得下），但滚动容器只剩 40px —— 应判为向上。
    setViewportHeight(2000)
    const anchor = withRect(document.createElement('span'), 300, 360)
    makeScroller(0, 400, anchor)
    expect(shouldOpenMenuUpward(anchor)).toBe(true)
  })
})
