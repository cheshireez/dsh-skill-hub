/** Stable identity for a catalog skill row.
 *
 * `name` alone is not unique: the merged catalog can contain same-named project
 * skills from multiple workspaces (and project skills can share a name with a
 * user-level skill). Row keys, optimistic updates, rollback and busy state must
 * therefore include the scope fields, not just the name.
 */
import type { CatalogSkill } from '../protocol.ts'

export type SkillIdentity = Pick<CatalogSkill, 'name'>
  & Partial<Pick<CatalogSkill, 'workspace' | 'source' | 'path'>>

/** Composite key used for React keys and busy/pending maps. */
export function skillIdentityKey(skill: SkillIdentity): string {
  return [skill.name, skill.workspace ?? '', skill.source ?? '', skill.path ?? ''].join('\u0000')
}

/** Whether `skill` is the row described by `target` (a name or a scoped identity). */
export function matchesSkillIdentity(skill: SkillIdentity, target: string | SkillIdentity): boolean {
  if (typeof target === 'string') return skill.name === target
  if (skill.name !== target.name) return false
  if ((skill.workspace ?? '') !== (target.workspace ?? '')) return false
  if (target.source !== undefined && skill.source !== target.source) return false
  if (target.path !== undefined && skill.path !== target.path) return false
  return true
}
