/**
 * 技能首次出现时间（sidecar 持久化）。
 *
 * 与文件 birthtime 不同：技能文件被复制、重装、从别处导入后 birthtime 会变，
 * 这里记的是 hub 第一次看见这个技能的时间，排序跨重装保持稳定。
 * 只增不改：已有条目永不被覆盖；技能删除后条目保留，装回时仍算原来的首见时间。
 */
import type { StoreCore } from './core.ts'

export interface FirstSeenSlice {
  /** 全部已登记的首次出现时间（技能名 → epoch ms）。 */
  listFirstSeen(): Promise<Record<string, number>>
  /** 登记尚未出现过的技能；已有条目保持不变，只有真正新增时才落盘。 */
  recordFirstSeen(entries: ReadonlyArray<{ name: string; at: number }>): Promise<void>
}

export function firstSeenSlice(core: StoreCore): FirstSeenSlice {
  const { state } = core
  return {
    async listFirstSeen(): Promise<Record<string, number>> {
      await core.ensureLoaded()
      return Object.fromEntries(state.firstSeen)
    },

    async recordFirstSeen(entries: ReadonlyArray<{ name: string; at: number }>): Promise<void> {
      await core.ensureLoaded()
      let changed = false
      for (const entry of entries) {
        if (entry.name === '' || !Number.isFinite(entry.at) || entry.at <= 0) continue
        if (state.firstSeen.has(entry.name)) continue
        state.firstSeen.set(entry.name, entry.at)
        changed = true
      }
      if (changed) await core.persist()
    },
  }
}
