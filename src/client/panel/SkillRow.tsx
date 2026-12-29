/**
 * One enabled skill row: name + invocation dots + usage meta, delete and
 * disable actions. Shared by the flat list and both grouped views.
 */

import { memo, useRef, useState, type JSX } from 'react'
import type { CatalogSkill, HubConfig } from '../../protocol.ts'
import type { SkillStatusFilter } from './hooks/useCatalogFlow.ts'
import { IconTrashOutline16 } from '../icons.tsx'
import { isDisplayNameDistinct, tt } from '../helpers.ts'
import { skillIdentityKey } from '../skill-identity.ts'
import { dotStyle, relativeTimeText } from './format.ts'
import { sourceLabel } from './source-label.ts'
import css from './panel.module.css'

/** The narrowed hub surface one skill row consumes. */
export interface SkillRowProps {
  skill: CatalogSkill
  /** skillName → usage stats. */
  uses: ReadonlyMap<string, { count: number; lastUsed?: number }>
  /** Effective hub config; null while it has not loaded. */
  hubConfig: HubConfig | null
  /** Names with an in-flight toggle/delete. */
  busyNames: ReadonlySet<string>
  /** Whether the edit affordances (delete) are shown. */
  editMode: boolean
  /** True while a tag operation runs (also blocks row deletes). */
  tagBusy: boolean
  /** Names that collide with another skill (duplicate badge). */
  duplicateNames: ReadonlySet<string>
  /** Status filter owned by the list shell; rows read it through SkillRows. */
  statusFilter?: SkillStatusFilter
  /** Hide the discovery-root badge — the by-location view already names it on the card. */
  hideSourceBadge?: boolean
  toggle: (skill: CatalogSkill, enabled: boolean) => Promise<void>
  openDetail: (name: string, workspace?: string) => Promise<void>
  requestDeleteSkill: (name: string) => void
}

/**
 * 菜单从按钮下沿往下最多占多少像素：3 项（详情/停用/删除）× 约 32px + 8px 内边距
 * + 与按钮的 6px 间距，取 132 留点余量。宁可多翻一次，也别只露出半截菜单。
 */
const MENU_DROP_SPACE = 132

/**
 * 菜单默认向下弹，但面板主体（`.panelWide` 是 `overflow-y: auto`）只按自己的底边裁：
 * 任何一行只要离下沿不足一个菜单高，向下弹的那几项就会被切掉半截。这里就近找那个
 * 滚动祖先：下方装不下、上方装得下，就改向上弹，让菜单整个留在可视区。找不到滚动
 * 祖先时退回视口判断。
 */
export function shouldOpenMenuUpward(anchor: Element): boolean {
  const button = anchor.getBoundingClientRect()
  const needsUpward = (viewTop: number, viewBottom: number): boolean =>
    viewBottom - button.bottom < MENU_DROP_SPACE && button.top - viewTop >= MENU_DROP_SPACE
  let el: Element | null = anchor.parentElement
  while (el !== null) {
    const { overflowY } = getComputedStyle(el)
    if (overflowY === 'auto' || overflowY === 'scroll') {
      const box = el.getBoundingClientRect()
      return needsUpward(box.top, box.bottom)
    }
    el = el.parentElement
  }
  return needsUpward(0, window.innerHeight)
}

export function SkillRowImpl(props: SkillRowProps): JSX.Element {
  const { skill, uses, hubConfig, busyNames, editMode, tagBusy, duplicateNames, hideSourceBadge, toggle, openDetail, requestDeleteSkill } = props
  const identityKey = skillIdentityKey(skill)
  const [menuOpen, setMenuOpen] = useState(false)
  /** 打开前定好方向，避免先向下渲染再翻上去的跳动。 */
  const [menuUp, setMenuUp] = useState(false)
  const menuAnchorRef = useRef<HTMLSpanElement>(null)
  const stat = uses.get(skill.name)
  const count = stat?.count ?? 0
  const lastUsed = stat?.lastUsed
  const isDuplicate = duplicateNames.has(skill.name)
  const externalSource = hideSourceBadge !== true && skill.source.startsWith('agent-') ? sourceLabel(skill.source) : null
  /** 单一状态圆点：模型可调 → 蓝；否则用户可调 → 绿。与聊天 / 菜单同规则。 */
  const dot = skill.invocation.modelInvocable
    ? <span className={css.dot + ' ' + css.dotModel} style={dotStyle(hubConfig?.dotModelColor)} title={tt('legend.model')} />
    : skill.invocation.userInvocable
      ? <span className={css.dot + ' ' + css.dotUser} style={dotStyle(hubConfig?.dotUserColor)} title={tt('legend.user')} />
      : null
  return (
    <div className={css.row + (skill.modelOverride === true ? ' ' + css.rowOff : '')}>
      <button
        type='button'
        className={css.rowMainButton}
        aria-label={tt('row.open', { name: skill.name })}
        onClick={() => { void openDetail(skill.name, skill.workspace) }}
      >
        <div className={css.rowMain}>
        <div className={css.rowName}>
          <span className={css.rowNameText}>{skill.name}</span>
          {externalSource !== null ? <span className={css.badge + ' ' + css.badgeSource} title={skill.source}>{externalSource}</span> : null}
          {isDisplayNameDistinct(skill.name, skill.displayName) ? <span className={css.displayName} title={skill.displayName}>{skill.displayName}</span> : null}
          {count > 0 && hubConfig?.showUseCount !== false ? <span className={css.useCount}>{count}</span> : null}
          {dot}
          {isDuplicate ? <span className={css.badge + ' ' + css.statusError} title={tt('row.duplicateHint')}>{tt('row.duplicate')}</span> : null}
          {skill.note !== undefined ? <span className={css.badge + ' ' + css.badgeNote} title={skill.note}>{tt('row.note')}</span> : null}
          {lastUsed !== undefined && hubConfig?.showUseTime !== false ? <span className={css.useTime}>{relativeTimeText(lastUsed)}</span> : null}
        </div>
          <div className={css.rowDesc} title={skill.description}>{skill.shortDescription ?? skill.description}</div>
        </div>
      </button>
      {skill.writable || skill.toggleable === true
        ? <>
            <button
              type='button'
              role='switch'
              aria-checked={!(skill.modelOverride === true)}
              aria-label={tt(skill.modelOverride === true ? 'row.enable' : 'row.disable')}
              title={skill.toggleable === true && !skill.writable ? tt('row.disableProjectHint') : undefined}
              className={css.switch + (skill.modelOverride === true ? '' : ' ' + css.switchOn)}
              disabled={busyNames.has(identityKey)}
              onClick={(event) => { event.stopPropagation(); void toggle(skill, skill.modelOverride === true) }}
            ><span className={css.switchThumb} /></button>
            {skill.modelOverride === true ? <span className={css.badge + ' ' + css.statusLocal} title={tt('row.modelOverrideHint')}>{tt('row.modelOverride')}</span> : null}
          </>
        : <span className={css.badge + ' ' + css.badgeReadonly}>{tt('row.readonly')}</span>}
      <span ref={menuAnchorRef} className={css.menuAnchor} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMenuOpen(false) }}>
        <button
          type='button'
          className={css.opBtn + ' ' + css.moreButton}
          aria-label={tt('row.more')}
          aria-haspopup='menu'
          aria-expanded={menuOpen}
          onClick={(event) => {
            event.stopPropagation()
            if (!menuOpen) setMenuUp(menuAnchorRef.current !== null && shouldOpenMenuUpward(menuAnchorRef.current))
            setMenuOpen((open) => !open)
          }}
        >⋯</button>
        {menuOpen ? <div className={css.menu + (menuUp ? ' ' + css.menuUp : '')} role='menu'>
          <button type='button' role='menuitem' className={css.menuItem} onClick={(event) => { event.stopPropagation(); setMenuOpen(false); void openDetail(skill.name, skill.workspace) }}>{tt('row.detail')}</button>
          {skill.writable || skill.toggleable === true ? <button type='button' role='menuitem' className={css.menuItem} disabled={busyNames.has(identityKey) || tagBusy} onClick={(event) => { event.stopPropagation(); setMenuOpen(false); void toggle(skill, skill.modelOverride === true) }}>{tt(skill.modelOverride === true ? 'row.enable' : 'row.disable')}</button> : null}
          {skill.writable ? <button type='button' role='menuitem' className={css.menuItem} disabled={busyNames.has(identityKey) || tagBusy} onClick={(event) => { event.stopPropagation(); setMenuOpen(false); requestDeleteSkill(skill.name) }}>{tt('row.delete')}</button> : null}
        </div> : null}
      </span>
      {editMode && skill.writable ? <button
        type='button'
        className={css.opBtn + ' ' + css.opDanger + ' ' + css.iconBtn}
        disabled={busyNames.has(identityKey) || tagBusy}
        title={tt('row.delete')}
        aria-label={tt('row.delete')}
        onClick={(event) => { event.stopPropagation(); requestDeleteSkill(skill.name) }}
      ><IconTrashOutline16 size={14} /></button> : null}
    </div>
  )
}

/**
 * 行级 memo —— 面板里唯一会被成百次渲染的组件。
 *
 * 5 秒轮询、搜索、筛选、排序都会让父级重跑；没有 memo 时每次都是「全部行 ×
 * 全量重建」。加上之后，只有 `skill` 引用变化（该行数据真变了）、或空闲态 /
 * 忙碌态 / 编辑模式变化时才重渲染。
 *
 * 生效前提（都在父级保证，改动时别破坏）：
 * - `toggle` 经 `catalogRef` 读快照，依赖收敛到 `[api, shared]`，引用稳定；
 * - `duplicateNames` 用 `useMemo` 缓存，不再每次 `new Set()`；
 * - 其余字段直接来自 state，值不变则引用不变。
 */
export const SkillRow = memo(SkillRowImpl)
