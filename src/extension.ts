/**
 * 只读扩展契约（issue #28）：Hub 作为技能目录与启停状态的唯一真相源，
 * 独立的路由器插件通过 Cordis 服务 `ctx.skillHub` 消费这份状态。
 *
 * 设计边界：
 *  - 只读：不提供写入、启停或路由执行入口；Router 策略由外部插件自行实现；
 *  - 稳定切片：只暴露路由所需的目录与生效后的 invocation 状态，
 *    不暴露 UI 私有字段（备注、图标、首见时间等）；
 *  - 版本化：`version` 字段与导出常量标识契约版本，后续只做向后兼容的字段追加。
 *
 * 消费方式（外部插件只依赖本文件导出的类型，不依赖 Hub 实现）：
 * ```ts
 * ctx.inject(['skillHub'], (sctx) => {
 *   const off = sctx.skillHub.subscribe((change) => { ... })
 *   const first = await sctx.skillHub.snapshot()
 * })
 * ```
 * 订阅只投递订阅之后的变化；先 `subscribe` 再 `snapshot` 可避免漏事件
 * （若事件与快照竞态，按 `revision` 丢弃旧值即可）。
 */
import type {} from '@deepseek-ai/cordis'
import type { CatalogResponse, CatalogSkill } from './protocol.ts'

/** 当前扩展契约版本号；字段只增不改，破坏性变更才升版本。 */
export const SKILL_HUB_EXTENSION_VERSION = 1

/** 一条技能在 hub 过滤/启停后的稳定只读视图。 */
export interface SkillHubSkill {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly displayName?: string
  readonly shortDescription?: string
  readonly provider: string
  /** 发现来源（user-dsh / user-agents / project-dsh / project-agents / bundled / ...）。 */
  readonly source: string
  /** 发现文件绝对路径（provider 未提供时缺省）。 */
  readonly path?: string
  /** 项目技能的所属工作区路径（仅 project-* 来源携带）。 */
  readonly workspace?: string
  readonly workspaceTitle?: string
  /** 生效后的调用策略（已合并 hub 的 invocation 覆盖）。 */
  readonly invocation: Readonly<{ modelInvocable: boolean; userInvocable: boolean }>
  /** 该技能被 hub 停用（模型自动调用关闭）时为 true。 */
  readonly modelOverride?: true
  /** 是否可经 hub 开关切换（可写或走 invocation 覆盖）。 */
  readonly toggleable?: true
  readonly writable: boolean
}

/** 某一修订号下的完整只读目录快照。 */
export interface SkillHubSnapshot {
  readonly version: 1
  /** 单调递增修订号：路由相关状态每次真正变化时 +1。 */
  readonly revision: number
  /** 快照生成时间（epoch ms）。 */
  readonly generatedAt: number
  /** 发现是否在稳定修订内完成（宿主 registry 的 complete 标记）。 */
  readonly complete: boolean
  /** 按 name / workspace / source 排序的全部可发现技能（含已停用行）。 */
  readonly skills: readonly SkillHubSkill[]
}

/** 一次真正影响路由的目录变化通知。 */
export interface SkillHubChange {
  readonly version: 1
  readonly revision: number
  readonly snapshot: SkillHubSnapshot
}

/** 暴露在 `ctx.skillHub` 上的只读服务面。 */
export interface SkillHubService {
  readonly version: 1
  /** 取当前生效的快照；内部缓存，失效后自动重建。 */
  snapshot(): Promise<SkillHubSnapshot>
  /** 订阅后续变化，返回取消订阅函数。 */
  subscribe(listener: (change: SkillHubChange) => void): () => void
}

/** Hub 内部使用的控制面（不对外暴露 `invalidate`/`dispose`）。 */
export interface SkillHubServiceController extends SkillHubService {
  /** 标记缓存失效；有订阅者时合并调度一次重建，仅在状态真变化时通知。 */
  invalidate(): void
  /** 插件卸载：清空订阅与定时器，不再重建。 */
  dispose(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** dsh-skill-hub 提供的只读目录契约（仅插件启用期间存在）。 */
    skillHub: SkillHubService
  }
}

/** 投影后的目录（用于计算是否真变化的内容指纹）。 */
interface ProjectedCatalog {
  readonly complete: boolean
  readonly skills: readonly SkillHubSkill[]
}

/**
 * 把目录响应投影为稳定的路由相关切片：UI 私有字段（note / firstSeenAt /
 * 图标等）不参与快照与变化判定，避免无关改动触发 Router 重建索引。
 */
export function projectCatalog(catalog: CatalogResponse): ProjectedCatalog {
  const skills = catalog.skills.map(projectSkill).sort(compareSkill)
  return { complete: catalog.complete, skills: Object.freeze(skills) }
}

function projectSkill(skill: CatalogSkill): SkillHubSkill {
  return Object.freeze({
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
    ...(skill.displayName !== undefined ? { displayName: skill.displayName } : {}),
    ...(skill.shortDescription !== undefined ? { shortDescription: skill.shortDescription } : {}),
    provider: skill.provider,
    source: skill.source,
    ...(skill.path !== undefined ? { path: skill.path } : {}),
    ...(skill.workspace !== undefined ? { workspace: skill.workspace } : {}),
    ...(skill.workspaceTitle !== undefined ? { workspaceTitle: skill.workspaceTitle } : {}),
    invocation: Object.freeze({ ...skill.invocation }),
    ...(skill.modelOverride === true ? { modelOverride: true as const } : {}),
    ...(skill.toggleable === true ? { toggleable: true as const } : {}),
    writable: skill.writable,
  })
}

function compareSkill(a: SkillHubSkill, b: SkillHubSkill): number {
  return a.name.localeCompare(b.name)
    || (a.workspace ?? '').localeCompare(b.workspace ?? '')
    || a.source.localeCompare(b.source)
}

export interface CreateSkillHubExtensionOptions {
  /** 后台刷新或订阅回调抛错时上报（不打断其他订阅者）。 */
  onError?: (error: unknown) => void
}

/**
 * Build the read-only service controller for one enabled plugin lifetime.
 *
 * Cache contract:
 *  - `snapshot()` shares one in-flight `load()` and rebuilds only after
 *    `invalidate()` or when no snapshot exists yet;
 *  - `invalidate()` alone does not build anything; with subscribers it
 *    schedules one coalesced rebuild (timer 0) and emits only when the
 *    projected fingerprint actually changed, so unrelated UI-only changes
 *    do not inflate `revision`;
 *  - listeners are isolated: one throwing listener never blocks the rest.
 */
export function createSkillHubExtension(
  load: () => Promise<CatalogResponse>,
  options: CreateSkillHubExtensionOptions = {},
): SkillHubServiceController {
  const listeners = new Set<(change: SkillHubChange) => void>()
  let revision = 0
  let cached: SkillHubSnapshot | undefined
  let publishedFingerprint: string | undefined
  let invalidation = 0
  let syncedInvalidation = 0
  let refreshing: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const reportError = (error: unknown): void => {
    try { options.onError?.(error) } catch { /* error reporter must not break delivery */ }
  }

  const clearTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const schedule = (): void => {
    if (disposed || timer !== undefined || listeners.size === 0) return
    timer = setTimeout(() => {
      timer = undefined
      if (disposed || listeners.size === 0) return
      void refresh().catch(reportError)
    }, 0)
    // A pending coalesced refresh must not keep a Node process alive.
    ;(timer as unknown as { unref?: () => void }).unref?.()
  }

  const applyCatalog = (catalog: CatalogResponse, mark: number): void => {
    const projected = projectCatalog(catalog)
    const fingerprint = JSON.stringify(projected)
    syncedInvalidation = mark
    if (cached !== undefined && publishedFingerprint === fingerprint) return
    revision += 1
    const snapshot: SkillHubSnapshot = Object.freeze({
      version: SKILL_HUB_EXTENSION_VERSION,
      revision,
      generatedAt: Date.now(),
      complete: projected.complete,
      skills: projected.skills,
    })
    cached = snapshot
    publishedFingerprint = fingerprint
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue
      try {
        listener({ version: SKILL_HUB_EXTENSION_VERSION, revision, snapshot })
      } catch (error) {
        reportError(error)
      }
    }
  }

  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (refreshing !== undefined) return refreshing
    const mark = invalidation
    refreshing = (async () => {
      try {
        const catalog = await load()
        if (disposed) return
        applyCatalog(catalog, mark)
      } finally {
        refreshing = undefined
      }
      if (!disposed && syncedInvalidation !== invalidation && listeners.size > 0) schedule()
    })()
    return refreshing
  }

  const snapshot = async (): Promise<SkillHubSnapshot> => {
    if (disposed) throw new Error('skillHub service has been disposed')
    clearTimer()
    while (cached === undefined || syncedInvalidation !== invalidation) {
      if (disposed) throw new Error('skillHub service has been disposed')
      await refresh()
    }
    return cached
  }

  const subscribe = (listener: (change: SkillHubChange) => void): (() => void) => {
    if (disposed) return () => {}
    listeners.add(listener)
    // 首次订阅（或无人订阅期间已失效）时补一次快照，避免只能等到下一次变化。
    if (cached === undefined || syncedInvalidation !== invalidation) schedule()
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) clearTimer()
    }
  }

  const invalidate = (): void => {
    if (disposed) return
    invalidation += 1
    schedule()
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    clearTimer()
    listeners.clear()
  }

  return {
    version: SKILL_HUB_EXTENSION_VERSION,
    snapshot,
    subscribe,
    invalidate,
    dispose,
  }
}
