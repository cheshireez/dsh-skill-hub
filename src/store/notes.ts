/**
 * 技能个人备注（sidecar 持久化）。
 *
 * 只存本机 sidecar：不写入 SKILL.md，不进入模型上下文，也不随市场更新/同步丢失
 * （按技能名保存）。文本首尾空白归一，空串表示清除备注。
 */
import type { StoreCore } from './core.ts'
import { StoreError } from './errors.ts'

export interface NotesSlice {
  /** 全部个人备注（技能名 → 文本）。 */
  listNotes(): Promise<Record<string, string>>
  getNote(name: string): Promise<string | undefined>
  /** 写入一条备注并返回归一化后的文本（空串 = 删除；未变化时不写盘）。 */
  setNote(name: string, note: string): Promise<string>
}

export function notesSlice(core: StoreCore): NotesSlice {
  const { state } = core
  return {
    async listNotes(): Promise<Record<string, string>> {
      await core.ensureLoaded()
      return Object.fromEntries(state.notes)
    },

    async getNote(name: string): Promise<string | undefined> {
      await core.ensureLoaded()
      return state.notes.get(name)
    },

    async setNote(name: string, note: string): Promise<string> {
      await core.ensureLoaded()
      if (name.trim() === '') throw new StoreError('validation', 'note skill name must not be empty')
      const normalized = note.trim()
      const current = state.notes.get(name)
      if (normalized === '') {
        if (current === undefined) return ''
        state.notes.delete(name)
        await core.persist()
        return ''
      }
      if (current === normalized) return normalized
      state.notes.set(name, normalized)
      await core.persist()
      return normalized
    },
  }
}
