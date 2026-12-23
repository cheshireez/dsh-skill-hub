/**
 * Full-page skill detail view: metadata, upstream source card with
 * check/sync/follow-delete actions, and the raw SKILL.md body. Pure
 * presentation — every state value and action arrives as a prop, so the
 * panel stays the single owner of state.
 */

import { useEffect, useRef, useState, type JSX } from 'react'
import type { GroupsResponse, HubConfig, SkillDetail, SourceCheckResult, SourcesResponse } from '../../protocol.ts'
import { copyTextToClipboard, isDisplayNameDistinct, tt } from '../helpers.ts'
import { isProjectSource } from '../grouping.ts'
import css from './panel.module.css'
import { dotStyle, formatDateTime, shortSha } from './format.ts'
import { SourceStatusBadge } from './SourceStatusBadge.tsx'
import { sourceLabel } from './source-label.ts'

export interface SkillDetailViewProps {
  detail: SkillDetail
  hubConfig: HubConfig | null
  /** skillName → usage stat (count + last used). */
  uses: ReadonlyMap<string, { count: number; lastUsed?: number }>
  groupsState: GroupsResponse | null
  sourcesState: SourcesResponse | null
  sourceCheck: Readonly<Record<string, SourceCheckResult>>
  checkingSource: string | null
  syncingSource: string | null
  /** Whether the skill is currently hub-disabled (served from the .disabled file). */
  disabled?: boolean
  /** Re-enable a hub-disabled skill. */
  onEnable?: () => void
  onBack: () => void
  /** Save this skill's personal hub-only note (empty string clears); resolves `undefined` on success or an error message. */
  onSaveNote: (note: string) => Promise<string | undefined>
  /** Render inside a modal shell instead of a full panel page. */
  modal?: boolean
  /** Check one source repo for upstream updates. */
  onCheck: (repo: string) => void
  /** Request syncing the skill (overwrites local edits; opens a confirm). */
  onSync: (repo: string, skills: string[]) => void
  /** Request following the upstream deletion (moves into the trash). */
  onFollowDelete: (repo: string, skills: string[]) => void
}

export function SkillDetailView(props: SkillDetailViewProps): JSX.Element {
  const { detail, hubConfig, uses, groupsState, sourcesState, sourceCheck, checkingSource, syncingSource, disabled, onEnable, onBack, onSaveNote, onCheck, onSync, onFollowDelete, modal } = props
  // Project skills are never part of a tracked upstream source: a same-name
  // user skill must not leak its source card into the project detail page.
  const detailSource = detail.source !== undefined && isProjectSource(detail.source)
    ? undefined
    : sourcesState?.sources.find((source) => source.skills.includes(detail.name))
  const detailCheck = detailSource !== undefined ? sourceCheck[detailSource.repo] : undefined
  const [copied, setCopied] = useState<string | null>(null)
  const copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { window.clearTimeout(copyTimer.current) }, [])
  // 个人备注草稿：只在切换到另一个技能时重置；保存成功后保留输入与「已保存」提示。
  const [noteDraft, setNoteDraft] = useState(detail.note ?? '')
  const [noteSaving, setNoteSaving] = useState(false)
  const [noteSaved, setNoteSaved] = useState(false)
  const [noteError, setNoteError] = useState<string | null>(null)
  useEffect(() => {
    setNoteDraft(detail.note ?? '')
    setNoteSaved(false)
    setNoteError(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在切换技能时重置，保存回写 note 时不能清掉已保存提示
  }, [detail.name])
  const saveNote = (): void => {
    if (noteSaving || noteDraft.trim() === (detail.note ?? '')) return
    setNoteSaving(true)
    setNoteSaved(false)
    setNoteError(null)
    void onSaveNote(noteDraft).then((error) => {
      if (error === undefined) setNoteSaved(true)
      else setNoteError(error)
    }).finally(() => { setNoteSaving(false) })
  }
  const copyText = (text: string, key: string): void => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return
      setCopied(key)
      window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => { setCopied(null) }, 1200)
    })
  }
  return (
    <div className={css.panel + (modal === true ? ' ' + css.panelModal : '')}>
      <div className={css.detailHead}>
        <button type='button' className={css.back} onClick={onBack}>{tt(modal === true ? 'detail.close' : 'detail.back')}</button>
        <span className={css.detailName + ' ' + css.detailNameWrap}>
          {detail.name}
          {isDisplayNameDistinct(detail.name, detail.displayName) ? <span className={css.displayName + ' ' + css.displayNameInline}>{detail.displayName}</span> : null}
          {detail.invocation.modelInvocable
            ? <span className={css.dot + ' ' + css.dotModel} style={dotStyle(hubConfig?.dotModelColor)} title={tt('legend.model')} />
            : detail.invocation.userInvocable
              ? <span className={css.dot + ' ' + css.dotUser} style={dotStyle(hubConfig?.dotUserColor)} title={tt('legend.user')} />
              : null}
        </span>
        <span className={css.actions + ' ' + css.detailActions}>
          {disabled === true && onEnable !== undefined ? <button type='button' className={css.opBtn} role='switch' aria-checked={false} aria-label={tt('row.enable')} onClick={onEnable}>{tt('row.enable')}</button> : null}
          <button type='button' className={css.opBtn} onClick={() => { copyText('$' + detail.name, 'mention') }}>{copied === 'mention' ? tt('detail.copied') : tt('detail.copyMention')}</button>
          {detail.path !== undefined ? <button type='button' className={css.opBtn} onClick={() => { const path = detail.path; if (path !== undefined) copyText(path, 'path') }}>{copied === 'path' ? tt('detail.copied') : tt('detail.copyPath')}</button> : null}
        </span>
      </div>
      <div className={css.detailMeta}>
        <div className={css.detailMetaLine}>{tt('detail.provider')}: {detail.provider}</div>
        {detail.source !== undefined ? <div className={css.detailMetaLine}>{tt('detail.source')}: <span title={detail.source}>{sourceLabel(detail.source)}</span> <span className={css.detailSourceRaw}>({detail.source})</span></div> : null}
        {detail.addedAt !== undefined ? <div className={css.detailMetaLine}>{tt('detail.addedAt')}: {formatDateTime(detail.addedAt)}</div> : null}
        {detail.updatedAt !== undefined ? <div className={css.detailMetaLine}>{tt('detail.updatedAt')}: {formatDateTime(detail.updatedAt)}</div> : null}
        {detail.path !== undefined ? <div className={css.detailMetaLine}>{tt('detail.path')}: {detail.path}</div> : null}
        {detail.whenToUse !== undefined ? <div className={css.detailMetaLine}>{tt('detail.whenToUse')}: {detail.whenToUse}</div> : null}
        {detail.argumentHint !== undefined ? <div className={css.detailMetaLine}>{tt('detail.argumentHint')}: {detail.argumentHint}</div> : null}
        {(() => {
          const stat = uses.get(detail.name)
          if (stat === undefined || stat.count === 0) return null
          const at = stat.lastUsed !== undefined ? ' · ' + new Date(stat.lastUsed).toLocaleString() : ''
          return <div className={css.detailMetaLine}>{tt('detail.uses')}: {stat.count}{at}</div>
        })()}
        {(() => {
          const tags = (groupsState?.tags ?? []).filter((tag) => tag.skillNames.includes(detail.name)).map((tag) => tag.name)
          return tags.length > 0 ? <div className={css.detailMetaLine}>{tt('detail.groups')}: {tags.join(', ')}</div> : null
        })()}
      </div>
      <div className={css.noteCard}>
        <label className={css.formLabel} htmlFor='skill-hub-note'>{tt('detail.note')}</label>
        <textarea
          id='skill-hub-note'
          className={css.input + ' ' + css.noteInput}
          value={noteDraft}
          rows={3}
          placeholder={tt('detail.notePlaceholder')}
          onChange={(event) => { setNoteDraft(event.target.value); setNoteSaved(false); setNoteError(null) }}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) saveNote() }}
        />
        <div className={css.noteHint}>{tt('detail.noteHint')}</div>
        {noteError !== null ? <div className={css.formError} role='alert'>{noteError}</div> : null}
        <div className={css.buttons}>
          <button type='button' className={css.button + ' ' + css.primary} disabled={noteSaving || noteDraft.trim() === (detail.note ?? '')} onClick={saveNote}>
            {noteSaving ? tt('detail.noteSaving') : tt('detail.noteSave')}
          </button>
          {noteSaved ? <span className={css.noteSaved} role='status'>{tt('detail.noteSaved')}</span> : null}
        </div>
      </div>
      {detailSource !== undefined ? (
        <div className={css.sourceCard}>
          <div className={css.sourceCardTitle}>
            <a className={css.sourceLink} href={'https://github.com/' + detailSource.repo} target='_blank' rel='noreferrer'>{detailSource.repo}</a>
            {detailSource.ref !== undefined ? <span className={css.badge + ' ' + css.badgeSource}>{detailSource.ref}</span> : null}
            <SourceStatusBadge check={detailCheck} />
          </div>
          <div className={css.detailMetaLine}>
            {tt('source.commit')}: {detailSource.commitSha === '' ? tt('source.unverified') : shortSha(detailSource.commitSha)}
          </div>
          <div className={css.buttons + ' ' + css.actionsTop}>
            <button type='button' className={css.opBtn} disabled={checkingSource !== null} onClick={() => { onCheck(detailSource.repo) }}>
              {checkingSource === detailSource.repo ? tt('source.checking') : tt('source.check')}
            </button>
            {disabled !== true ? (
              <>
                <button type='button' className={css.opBtn} disabled={syncingSource !== null} onClick={() => { onSync(detailSource.repo, [detail.name]) }}>
                  {syncingSource === detailSource.repo ? tt('source.syncing') : tt('source.sync')}
                </button>
                {detailCheck?.deleted.includes(detail.name) === true
                  ? <button type='button' className={css.opBtn + ' ' + css.opDanger} onClick={() => { onFollowDelete(detailSource.repo, [detail.name]) }}>{tt('source.followDelete')}</button>
                  : null}
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <p className={css.hintLine}>{tt('source.private')}</p>
      )}
      <pre className={css.detailContent}>{detail.content}</pre>
    </div>
  )
}
