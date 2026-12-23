/**
 * routes 共享层 · 目录装配：已知工作区清单、完整目录响应（时间戳/interface
 * 元数据/重名诊断）与详情映射。从 helpers.ts 原样搬出，行为不变。
 */

import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill'
import {
  computeAnnouncementBudget,
  isProjectSource,
  type CatalogResponse,
  type CatalogSkill,
  type SkillDetail,
  type WritableRoot,
} from '../protocol.ts'
import { rootPath, readSkillInterface, scanDiagnostics, type SkillInterface } from '../skillfs.ts'
import { CURRENT_VERSION } from '../update.ts'
import { homeOf, isWritableSource, type SkillHubRouteDeps } from './deps.ts'

/**
 * 目录中存在的技能名集合。默认（`includeDisabled` 未显式关闭）为「启用目录 ∪
 * 已禁用名单」——tag 成员校验用：技能被禁用后不该从 tag 里掉出去。
 *
 * 导入去重必须传 `{ includeDisabled: false }`：禁用只意味着「暂不启用」，把它
 * 算作「已存在」会让一次禁用产生「永久占名」的副作用，真技能再也导不进来
 * （issue #16）。
 */
export async function knownSkillNames(
  deps: SkillHubRouteDeps,
  options?: { includeDisabled?: boolean },
): Promise<Set<string>> {
  const snapshot = await deps.skills.snapshot()
  const names = new Set(snapshot.skills.map((skill) => skill.name))
  if (options?.includeDisabled === false) return names
  for (const disabled of await deps.store.listDisabled()) names.add(disabled.name)
  return names
}

/** 已知工作区条目（dsh 的 workspace.json 表）。 */
export interface WorkspaceEntry {
  path: string
  title: string
}

/**
 * 读取 dsh 的已知工作区清单（~/.dsh/storages/workspace.json 的
 * tables.workspaces 表）。面板默认视图据此合并所有工作区的项目技能；
 * 文件缺失/损坏时返回空清单（回退为仅用户级视图）。
 */
export async function workspaceEntries(home: string): Promise<WorkspaceEntry[]> {
  try {
    const raw = await readFile(join(home, 'storages', 'workspace.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    const tables = typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>).tables as Record<string, unknown> | undefined
      : undefined
    const workspaces = tables !== undefined && typeof tables === 'object'
      ? (tables as Record<string, unknown>).workspaces as Record<string, unknown> | undefined
      : undefined
    const entries: WorkspaceEntry[] = []
    if (workspaces !== undefined && typeof workspaces === 'object') {
      for (const record of Object.values(workspaces)) {
        const entry = record as { path?: unknown; title?: unknown } | null
        if (entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && entry.path !== '') {
          entries.push({
            path: entry.path,
            title: typeof entry.title === 'string' && entry.title !== '' ? entry.title : entry.path,
          })
        }
      }
    }
    return entries
  } catch {
    return []
  }
}

/**
 * Build the full catalog response (shared by catalog/toggle/create handlers).
 * 显式 cwd 只看该工作区；否则合并所有已知工作区（workspace.json）的项目技能
 * + 用户级技能，同名技能先到先得；没有任何工作区时回退为仅用户级视图。
 */
export async function buildCatalog(deps: SkillHubRouteDeps, cwd?: string): Promise<CatalogResponse> {
  const home = homeOf(deps)
  let workspaces: WorkspaceEntry[]
  if (cwd !== undefined && cwd !== '') {
    workspaces = [{ path: cwd, title: cwd }]
  } else {
    workspaces = await workspaceEntries(home)
    if (workspaces.length === 0) workspaces = [{ path: '', title: '' }]
  }
  // Project skills with same name but different workspace are distinct entries (grouped by workspace in SourcesView), so key includes workspace for project sources.
  const byKey = new Map<string, { skill: SkillSummary; workspace?: string; workspaceTitle?: string }>()
  // Distinct identities per logical key: the same skill reappearing across
  // workspace snapshots (same source+provider) is one skill, not a duplicate.
  // Only different source/provider identities sharing a name are ambiguous.
  const identitiesByKey = new Map<string, Set<string>>()
  let complete = true
  for (const ws of workspaces) {
    const lookup = ws.path !== '' ? { cwd: ws.path } : undefined
    const snapshot = await deps.skills.snapshot(lookup)
    if (!snapshot.complete) complete = false
    for (const skill of snapshot.skills) {
      const logicalKey = isProjectSource(skill.source) && ws.path !== '' ? `${skill.name}\0${ws.path}\0${skill.source}` : skill.name
      // Duplicate detection is by name + workspace for project skills: the two
      // project roots (.dsh/.agents) of one workspace are the same identity
      // namespace even though they are separate rows in `byKey`.
      const identityKey = isProjectSource(skill.source) && ws.path !== '' ? `${skill.name}\0${ws.path}` : skill.name
      let identities = identitiesByKey.get(identityKey)
      if (identities === undefined) {
        identities = new Set()
        identitiesByKey.set(identityKey, identities)
      }
      identities.add(skill.source + '\0' + skill.provider)
      if (byKey.has(logicalKey)) continue
      byKey.set(logicalKey, {
        skill,
        ...(isProjectSource(skill.source) && ws.path !== '' ? { workspace: ws.path, workspaceTitle: ws.title } : {}),
      })
    }
  }
  const disabled = await deps.store.listDisabled()
  const overridden = new Set(await deps.store.listInvocationOverrides())
  // 个人备注只随目录一起下发用于展示（不进系统提示词，也不参与公告预算）。
  const notes = await deps.store.listNotes()
  const byName = byKey
  // Disabled records are user intent (a paused local skill), not another
  // active identity. A disabled sidecar can coexist with an active copy from
  // a different root (e.g. a CC Switch install); counting it here would flag
  // a perfectly normal active row as a duplicate. Only active providers count.
  const duplicateNames = [...identitiesByKey.entries()]
    .filter(([, identities]) => identities.size > 1)
    .map(([key]) => key.split('\0')[0])
    .filter((name, idx, arr) => arr.indexOf(name) === idx)
    .sort((a, b) => a.localeCompare(b))
  // 添加/更新时间 = 用户级技能文件的创建/修改时间（排序与详情展示用）。
  // snapshot 只给 SkillSummary（无 path），所以按可写根推断路径；非用户级
  // 来源没有稳定路径，省略字段，客户端排序会把它放到末尾。
  // 全部技能并发收集（面板每 5 秒轮询一次，逐个串行 stat 会让响应随技能
  // 数量线性变慢）。
  const timesByName = new Map<string, { addedAt: number; updatedAt: number }>()
  await Promise.all([...byName.entries()].map(async ([logicalKey, { skill }]) => {
    if (!isWritableSource(skill.source)) return
    const base = rootPath(skill.source as WritableRoot, home)
    for (const candidate of [join(base, skill.name, 'SKILL.md'), join(base, skill.name), join(base, skill.name + '.md')]) {
      try {
        const times = await stat(candidate)
        timesByName.set(logicalKey, { addedAt: times.birthtimeMs, updatedAt: times.mtimeMs })
        return
      } catch {
        // 目录/文件不存在则尝试下一个候选路径。
      }
    }
  }))
  // 首次出现时间：sidecar 里已有的值优先（文件被复制/重装换了 birthtime 也不变）；
  // 第一次见到的技能以文件创建时间为初值（拿不到就用当前时间），并立即落盘。
  const firstSeen: Record<string, number> = await deps.store.listFirstSeen()
  const now = Date.now()
  const unseen: Array<{ name: string; at: number }> = []
  const queued = new Set<string>()
  for (const [logicalKey, { skill }] of byName) {
    // 同名多工作区技能共用一个首见时间：只登记第一次。
    if (firstSeen[skill.name] !== undefined || queued.has(skill.name)) continue
    queued.add(skill.name)
    const birth = timesByName.get(logicalKey)?.addedAt
    unseen.push({ name: skill.name, at: typeof birth === 'number' && Number.isFinite(birth) && birth > 0 ? birth : now })
  }
  if (unseen.length > 0) {
    try {
      await deps.store.recordFirstSeen(unseen)
    } catch {
      // sidecar 被写入封锁（损坏 / 更新 schema）时不让读目录 500：本次仍用推断值展示。
    }
    for (const entry of unseen) firstSeen[entry.name] = entry.at
  }
  // UI metadata from agents/openai.yaml (codex SkillInterface) — best-effort, no error if missing.
  // 按逻辑键（name[+workspace+source]）而非技能名缓存：两个工作区的同名项目
  // 技能是不同的行，否则会互相串显示最后读到的那份 interface。
  const interfaceByName = new Map<string, SkillInterface>()
  await Promise.all([...byName.entries()].map(async ([logicalKey, { skill, workspace }]) => {
    const candidates: string[] = []
    if (isWritableSource(skill.source as WritableRoot)) {
      candidates.push(join(rootPath(skill.source as WritableRoot, home), skill.name))
    } else if (isProjectSource(skill.source) && workspace !== undefined) {
      candidates.push(join(workspace, skill.source === 'project-dsh' ? '.dsh/skills' : '.agents/skills', skill.name))
    } else if (isProjectSource(skill.source)) {
      for (const ws of workspaces) if (ws.path !== '') candidates.push(join(ws.path, skill.source === 'project-dsh' ? '.dsh/skills' : '.agents/skills', skill.name))
    }
    for (const dir of candidates) {
      try {
        const iface = await readSkillInterface(dir)
        if (iface !== undefined) {
          interfaceByName.set(logicalKey, iface)
          return
        }
      } catch {
        // ignore
      }
    }
  }))
  const skills: CatalogSkill[] = [...byName.entries()].map(([logicalKey, { skill, workspace, workspaceTitle }]) => {
    const row: CatalogSkill = {
      name: skill.name,
      description: skill.description,
      ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
      invocation: {
        modelInvocable: skill.invocation.modelInvocable,
        userInvocable: skill.invocation.userInvocable,
      },
      provider: skill.provider,
      ...(skill.path !== undefined ? { path: skill.path } : {}),
      writable: isWritableSource(skill.source),
      // 有发现路径的技能都可开关（invocation 覆盖，不动文件）；可写根的技能由 writable 蕴含开关能力。
      ...(skill.path !== undefined ? { toggleable: true } : {}),
      // hub 关掉的模型调用（项目技能停用）：UI 据此显示开关状态与提示。
      ...(skill.path !== undefined && overridden.has(skill.path) ? { modelOverride: true } : {}),
      source: skill.source,
      ...(workspace !== undefined ? { workspace, workspaceTitle: workspaceTitle ?? workspace } : {}),
    }
    const times = timesByName.get(logicalKey)
    if (times !== undefined) {
      row.addedAt = times.addedAt
      row.updatedAt = times.updatedAt
    }
    const seenAt = firstSeen[skill.name]
    if (seenAt !== undefined) row.firstSeenAt = seenAt
    const note = notes[skill.name]
    if (note !== undefined) row.note = note
    const iface = interfaceByName.get(logicalKey)
    if (iface !== undefined) applyInterface(row, iface)
    return row
  })
  // 两个 root 的诊断扫描互不依赖：面板每 5 秒轮询一次 /catalog，串行会让响应
  // 随技能数量线性变慢。扫描内部的逐条读盘也已是并发的（见 scanDiagnostics）。
  const [userDshDiagnostics, userAgentsDiagnostics] = await Promise.all([
    scanDiagnostics('user-dsh', home),
    scanDiagnostics('user-agents', home),
  ])
  const diagnostics = [...userDshDiagnostics, ...userAgentsDiagnostics]
  return {
    ok: true,
    pluginVersion: CURRENT_VERSION,
    complete,
    skills,
    disabled,
    diagnostics,
    announcement: computeAnnouncementBudget(skills),
    workspaces,
    ...(duplicateNames.length > 0 ? { duplicateNames } : {}),
  }
}

/** agents/openai.yaml 的 interface 元数据 → 目录行/详情行（catalog 与详情共用）。 */
export function applyInterface<T extends SkillInterface>(row: T, iface: SkillInterface): void {
  if (iface.displayName !== undefined) row.displayName = iface.displayName
  if (iface.shortDescription !== undefined) row.shortDescription = iface.shortDescription
  if (iface.brandColor !== undefined) row.brandColor = iface.brandColor
  if (iface.iconSmall !== undefined) row.iconSmall = iface.iconSmall
  if (iface.iconLarge !== undefined) row.iconLarge = iface.iconLarge
  if (iface.defaultPrompt !== undefined) row.defaultPrompt = iface.defaultPrompt
}

/** Map a loaded definition onto the wire shape. */
export function toDetail(skill: SkillDefinition): SkillDetail {
  return {
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
    invocation: {
      modelInvocable: skill.invocation.modelInvocable,
      userInvocable: skill.invocation.userInvocable,
    },
    provider: skill.provider,
    source: skill.source,
    ...(skill.path !== undefined ? { path: skill.path } : {}),
    content: skill.content,
  }
}
