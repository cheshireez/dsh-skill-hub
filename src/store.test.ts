import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SkillHubStore, STORE_VERSION, statePath } from './store.ts'

describe('SkillHubStore', () => {
  let dir: string
  let file: string
  let store: SkillHubStore

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-skill-hub-store-'))
    file = statePath(dir)
    store = new SkillHubStore(file)
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('starts empty when no state file exists', async () => {
    expect(await store.listDisabled()).toEqual([])
    // 空 store 自动拥有默认角色「通用」。
    const tags = await store.listTags()
    expect(tags).toHaveLength(1)
    expect(tags[0]).toMatchObject({ name: '通用', default: true })
  })

  it('persists disabled entries and reloads them', async () => {
    await store.addDisabled({ name: 'demo-skill', description: 'demo', path: '/tmp/demo/SKILL.md.disabled', root: 'user-dsh', disabledAt: 1234 })
    const reloaded = new SkillHubStore(file)
    const entries = await reloaded.listDisabled()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ name: 'demo-skill', path: '/tmp/demo/SKILL.md.disabled', root: 'user-dsh', disabledAt: 1234 })
  })

  it('removes entries on removeDisabled', async () => {
    await store.addDisabled({ name: 'a', description: '', path: '/tmp/a.md.disabled', root: 'user-dsh', disabledAt: 1 })
    await store.removeDisabled('a')
    expect(await store.listDisabled()).toEqual([])
    expect(await new SkillHubStore(file).listDisabled()).toEqual([])
  })

  it('preserves a corrupt state file instead of overwriting it', async () => {
    await writeFile(file, 'not json at all', 'utf8')
    expect(await store.listDisabled()).toEqual([])
    // A write must be refused, otherwise the original bytes are lost forever.
    await expect(store.addDisabled({ name: 'x', description: '', path: '/tmp/x.md.disabled', root: 'user-agents', disabledAt: 2 }))
      .rejects.toThrow(/refusing to overwrite/)
    expect(await readFile(file, 'utf8')).toBe('not json at all')
  })

  it('serializes concurrent cold reads behind one load', async () => {
    // The old implementation set `loaded = true` before awaiting readFile, so
    // the second caller could observe an unfilled store and persist over it.
    const [a, b] = await Promise.all([store.listTags(), store.listTags()])
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
    expect(a[0].id).toBe(b[0].id)
    expect(await new SkillHubStore(file).listTags()).toHaveLength(1)
  })

  // ------------------------------------------------------- tag 分组
  it('persists tag groups and reloads them', async () => {
    const tag = await store.saveTag({ name: 'web' })
    expect(tag.id).toBeTruthy()
    expect(tag.skillNames).toEqual([])
    await store.setTagMembers(tag.id, ['a', 'b', 'b', ''])
    const reloaded = new SkillHubStore(file)
    const tags = await reloaded.listTags()
    // 默认角色「通用」始终存在。
    expect(tags.some((t) => t.default === true)).toBe(true)
    const saved = tags.find((t) => t.id === tag.id)
    expect(saved).toMatchObject({ id: tag.id, name: 'web' })
    // 成员去重 + 去空
    expect(saved?.skillNames).toEqual(['a', 'b'])
  })

  it('renames a tag keeping its members', async () => {
    const tag = await store.saveTag({ name: 'old' })
    await store.setTagMembers(tag.id, ['x'])
    const renamed = await store.saveTag({ id: tag.id, name: 'new' })
    expect(renamed.name).toBe('new')
    expect(renamed.skillNames).toEqual(['x'])
  })

  it('deletes a tag and rejects empty names, and refuses to delete the default role', async () => {
    const tag = await store.saveTag({ name: 'tmp' })
    await store.deleteTag(tag.id)
    const after = await store.listTags()
    expect(after.find((t) => t.id === tag.id)).toBeUndefined()
    // 默认角色不可删除。
    const def = await store.getDefaultTag()
    expect(def).toBeDefined()
    await expect(store.deleteTag(def!.id)).rejects.toThrow(/default role/)
    await expect(store.saveTag({ name: '  ' })).rejects.toThrow()
  })

  it('adds a skill to a tag (deduplicated) and persists the default role', async () => {
    const def = await store.getDefaultTag()
    expect(def).toBeDefined()
    await store.addSkillToTag(def!.id, 'a')
    await store.addSkillToTag(def!.id, 'a')
    const tags = await new SkillHubStore(file).listTags()
    expect(tags.find((t) => t.default === true)?.skillNames).toEqual(['a'])
  })

  it('removes one skill from every tag group', async () => {
    const first = await store.saveTag({ name: 'web' })
    const second = await store.saveTag({ name: 'cli' })
    await store.setTagMembers(first.id, ['a', 'b'])
    await store.setTagMembers(second.id, ['a'])
    await store.removeSkillFromTags('a')
    const tags = await store.listTags()
    expect(tags.find((tag) => tag.id === first.id)?.skillNames).toEqual(['b'])
    expect(tags.find((tag) => tag.id === second.id)?.skillNames).toEqual([])
    const reloaded = new SkillHubStore(file)
    expect((await reloaded.listTags()).find((tag) => tag.id === first.id)?.skillNames).toEqual(['b'])
  })

  // ------------------------------------------------------- 来源记录
  it('upserts source skills, merges manifests, and persists them', async () => {
    await store.addSourceSkill('anthropics/skills', 'skills', 'sha-1', undefined, 'docx')
    await store.addSourceSkill('anthropics/skills', 'skills', 'sha-1', undefined, 'pdf')
    await store.mergeSourceManifest('anthropics/skills', { 'skills/docx/SKILL.md': 120 })
    const sources = await store.listSources()
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ repo: 'anthropics/skills', root: 'skills', commitSha: 'sha-1', skills: ['docx', 'pdf'] })
    expect(sources[0].manifest).toEqual({ 'skills/docx/SKILL.md': 120 })
    // 持久化后完整读回
    const reloaded = new SkillHubStore(file)
    const again = await reloaded.listSources()
    expect(again).toHaveLength(1)
    expect(again[0].skills).toEqual(['docx', 'pdf'])
    expect(again[0].manifest).toEqual({ 'skills/docx/SKILL.md': 120 })
  })

  it('persists a per-skill local hash across reloads (hydrate must not whitelist it away)', async () => {
    await store.addSourceSkill('a/b', 'skills', 'sha-1', undefined, 'one')
    await store.addSourceSkill('a/b', 'skills', 'sha-1', undefined, 'two')
    await store.setSourceSkillHash('a/b', 'one', 'hash-one')
    await store.setSourceSkillHash('a/b', 'two', 'hash-two')
    // hydrateMigratedState 每次装载都会白名单重建来源记录：漏掉新字段就会
    // 「写得进去、读不回来」，第一次 check 之后哈希全丢。
    const reloaded = new SkillHubStore(file)
    expect((await reloaded.getSource('a/b'))?.localHashes).toEqual({ one: 'hash-one', two: 'hash-two' })
  })

  it('drops hashes for skills that leave the source', async () => {
    await store.addSourceSkill('a/b', 'skills', 'sha-1', undefined, 'one')
    await store.addSourceSkill('a/b', 'skills', 'sha-1', undefined, 'two')
    await store.setSourceSkillHash('a/b', 'one', 'hash-one')
    await store.setSourceSkillHash('a/b', 'two', 'hash-two')
    // 裁剪来源成员：留下的技能保留哈希，被移除的不能再留着（同名技能下次
    // 导入会拿旧哈希比对，误报「本地已改」）。
    await store.setSourceSkills('a/b', ['two'])
    expect((await store.getSource('a/b'))?.localHashes).toEqual({ two: 'hash-two' })
    await store.removeSkillFromSources('two')
    expect(await store.getSource('a/b')).toBeUndefined()
  })

  // issue #15 follow-up: one repo owns one source row, hence one pinned ref, so
  // a later import must re-pin it. Keeping the first import's ref/sha made
  // `check` compare a stale sha and `sync` re-download the old ref over
  // tag-pinned content — the same "pinning a tag means nothing" failure.
  it('re-pins the source to the ref and sha of the latest import', async () => {
    await store.addSourceSkill('a/b', 'skills', 'sha-main', 'main', 'one')
    expect(await store.getSource('a/b')).toMatchObject({ ref: 'main', commitSha: 'sha-main' })

    await store.addSourceSkill('a/b', 'skills', 'sha-tag', 'v1.2.0', 'two')
    expect(await store.getSource('a/b')).toMatchObject({ ref: 'v1.2.0', commitSha: 'sha-tag', skills: ['one', 'two'] })

    // An import from the default branch clears the pin instead of keeping it.
    await store.addSourceSkill('a/b', 'skills', 'sha-default', undefined, 'three')
    const unpinned = await store.getSource('a/b')
    expect(unpinned?.ref).toBeUndefined()
    expect(unpinned?.commitSha).toBe('sha-default')
    expect(unpinned?.skills).toEqual(['one', 'three', 'two'])

    // The cleared pin survives the sidecar round trip.
    const reloaded = new SkillHubStore(file)
    const persisted = await reloaded.getSource('a/b')
    expect(persisted?.ref).toBeUndefined()
    expect(persisted?.commitSha).toBe('sha-default')
  })

  it('drops only the given skill directory from the baseline', async () => {
    await store.addSourceSkill('a/b', 'skills', 'sha-1', undefined, 'docx')
    await store.addSourceSkill('a/b', 'skills', 'sha-1', undefined, 'pdf')
    await store.mergeSourceManifest('a/b', { 'skills/docx/SKILL.md': 1, 'skills/docx/gone.md': 2, 'skills/pdf/SKILL.md': 3 })
    // Re-merging docx must drop its stale baseline without touching pdf.
    await store.mergeSourceManifest('a/b', { 'skills/docx/SKILL.md': 1 }, 'skills/docx')
    const sources = await store.listSources()
    expect(sources[0].manifest).toEqual({ 'skills/pdf/SKILL.md': 3, 'skills/docx/SKILL.md': 1 })
  })

  it('replaces the whole baseline for a skill at the repo root', async () => {
    await store.addSourceSkill('blader/humanizer', '', 'sha-1', undefined, 'humanizer')
    await store.mergeSourceManifest('blader/humanizer', { 'SKILL.md': 1, 'old.md': 2 }, '')
    await store.mergeSourceManifest('blader/humanizer', { 'SKILL.md': 900, 'README.md': 30 }, '')
    const sources = await store.listSources()
    // The empty prefix covers the whole tree, so the upstream-dropped old.md
    // must not linger — otherwise the diff would report "changed" forever.
    expect(sources[0].manifest).toEqual({ 'SKILL.md': 900, 'README.md': 30 })
  })

  it('derives origins from sources and drops empty sources', async () => {
    await store.addSourceSkill('repo/a', 'skills', '', undefined, 'one')
    await store.addSourceSkill('repo/a', 'skills', '', undefined, 'two')
    expect(await store.listOrigins()).toEqual({ one: 'repo/a', two: 'repo/a' })
    await store.setSourceSkills('repo/a', ['two'])
    expect(await store.listOrigins()).toEqual({ two: 'repo/a' })
    await store.setSourceSkills('repo/a', [])
    expect(await store.listSources()).toEqual([])
    expect(await store.listOrigins()).toEqual({})
  })

  it('removes one skill from every source and drops emptied sources', async () => {
    await store.addSourceSkill('repo/a', 'skills', '', undefined, 'one')
    await store.addSourceSkill('repo/a', 'skills', '', undefined, 'two')
    await store.addSourceSkill('repo/b', 'skills', '', undefined, 'one')
    await store.removeSkillFromSources('one')
    expect((await store.getSource('repo/a'))?.skills).toEqual(['two'])
    expect(await store.getSource('repo/b')).toBeUndefined()
    expect(await store.listOrigins()).toEqual({ two: 'repo/a' })
    const reloaded = new SkillHubStore(file)
    expect((await reloaded.listSources()).map((source) => source.repo)).toEqual(['repo/a'])
  })

  it('updates the commit snapshot', async () => {
    await store.addSourceSkill('repo/a', 'skills', 'old', undefined, 'one')
    await store.setSourceCommit('repo/a', 'new')
    expect((await store.getSource('repo/a'))?.commitSha).toBe('new')
  })

  // ------------------------------------------------------ 市场源
  it('adds, deduplicates, removes, and persists market sources', async () => {
    await store.addMarketSource('anthropics/skills')
    await store.addMarketSource('anthropics/skills')
    await store.addMarketSource('other/repo', 'v1.0.0')
    expect(await store.listMarketSources()).toEqual([
      { repo: 'anthropics/skills' },
      { repo: 'other/repo', ref: 'v1.0.0' },
    ])
    await store.removeMarketSource('anthropics/skills')
    expect(await store.listMarketSources()).toEqual([{ repo: 'other/repo', ref: 'v1.0.0' }])
    const reloaded = new SkillHubStore(file)
    expect(await reloaded.listMarketSources()).toEqual([{ repo: 'other/repo', ref: 'v1.0.0' }])
  })

  it('pins, re-pins, and records market source commits', async () => {
    await store.addMarketSource('a/b')
    await store.setMarketSourceRef('a/b', 'main')
    expect(await store.getMarketSource('a/b')).toEqual({ repo: 'a/b', ref: 'main' })
    await store.setMarketSourceCommit('a/b', 'sha1')
    expect(await store.getMarketSource('a/b')).toEqual({ repo: 'a/b', ref: 'main', commitSha: 'sha1' })
    await store.setMarketSourceRef('a/b', 'v2.0.0')
    // 改 ref 会清掉旧的 commit 基线。
    expect(await store.getMarketSource('a/b')).toEqual({ repo: 'a/b', ref: 'v2.0.0' })

    // 重新添加已有源并带新 ref 也等价于改 pin：旧 ref 的 commit 基线必须清掉。
    await store.addMarketSource('c/d', 'v1.0.0')
    await store.setMarketSourceCommit('c/d', 'sha-c1')
    await store.addMarketSource('c/d', 'v2.0.0')
    expect(await store.getMarketSource('c/d')).toEqual({ repo: 'c/d', ref: 'v2.0.0' })

    // 原子 pin：ref + commit 一次写入。
    await store.addMarketSource('e/f')
    await store.setMarketSourcePin('e/f', 'v3.0.0', 'sha-ef')
    expect(await store.getMarketSource('e/f')).toEqual({ repo: 'e/f', ref: 'v3.0.0', commitSha: 'sha-ef' })
  })

  it('keeps the commit baseline when confirming the same market source ref', async () => {
    await store.addMarketSource('same/ref', 'v1.0.0')
    await store.setMarketSourceCommit('same/ref', 'sha-same')
    await store.setMarketSourceRef('same/ref', 'v1.0.0')
    expect(await store.getMarketSource('same/ref')).toEqual({ repo: 'same/ref', ref: 'v1.0.0', commitSha: 'sha-same' })
  })

  // ------------------------------------------------------- 回收站
  it('records, lists, and clears trash entries', async () => {
    await store.addTrash({ name: 'gone-skill', path: '/tmp/.trash/gone-skill-123', movedAt: 42, sourcePath: '/tmp/skills/gone-skill' })
    await store.addTrash({ name: 'older', path: '/tmp/.trash/older-1', movedAt: 10 })
    const trash = await store.listTrash()
    expect(trash.map((entry) => entry.name)).toEqual(['gone-skill', 'older']) // newest first
    await store.removeTrash('/tmp/.trash/gone-skill-123')
    const reloaded = new SkillHubStore(file)
    expect(await reloaded.listTrash()).toHaveLength(1)
    expect(await reloaded.getTrash('older')).toMatchObject({ name: 'older' })
  })

  it('keeps several trash entries sharing one skill name (no silent overwrite)', async () => {
    // 同一个名字先后入站两次（重复删除，或磁盘上两种发现形态各进一次）：
    // 按名字索引会让后一条覆盖前一条，前一份目录就成了谁都指不到的孤儿。
    await store.addTrash({ name: 'dup', path: '/tmp/.trash/dup-1', movedAt: 1, sourcePath: '/tmp/skills/dup' })
    await store.addTrash({ name: 'dup', path: '/tmp/.trash/dup.md.disabled-2', movedAt: 2, sourcePath: '/tmp/skills/dup.md.disabled' })
    const reloaded = new SkillHubStore(file)
    expect((await reloaded.listTrash()).map((entry) => entry.path).sort()).toEqual([
      '/tmp/.trash/dup-1',
      '/tmp/.trash/dup.md.disabled-2',
    ])
    // getTrash 按名字取最新的一条（恢复入口用）。
    expect(await reloaded.getTrash('dup')).toMatchObject({ path: '/tmp/.trash/dup.md.disabled-2' })
    await reloaded.removeTrash('/tmp/.trash/dup.md.disabled-2')
    expect(await reloaded.getTrash('dup')).toMatchObject({ path: '/tmp/.trash/dup-1' })
  })

  it('persists the trash source path', async () => {
    await store.addTrash({ name: 'flat-gone', path: '/tmp/.trash/flat-gone.md-1', movedAt: 7, sourcePath: '/tmp/skills/flat-gone.md' })
    const reloaded = new SkillHubStore(file)
    expect(await reloaded.getTrash('flat-gone')).toMatchObject({ name: 'flat-gone', sourcePath: '/tmp/skills/flat-gone.md' })
  })

  it('persists the trash origin snapshot and role ids (restore keeps grouping)', async () => {
    await store.addTrash({
      name: 'tracked-gone',
      path: '/tmp/.trash/tracked-gone-1',
      movedAt: 5,
      origin: { repo: 'repo/x', root: 'skills', ref: 'v1.0.0', commitSha: 'abc123' },
      tagIds: ['tag-1', 'tag-2'],
    })
    const reloaded = new SkillHubStore(file)
    expect(await reloaded.getTrash('tracked-gone')).toMatchObject({
      name: 'tracked-gone',
      origin: { repo: 'repo/x', root: 'skills', ref: 'v1.0.0', commitSha: 'abc123' },
      tagIds: ['tag-1', 'tag-2'],
    })
  })

  // ------------------------------------------------------- 显示配置
  it('persists display toggles in config', async () => {
    await store.setConfig({ showUseCount: false, showGroupSummary: false })
    const reloaded = new SkillHubStore(file)
    const cfg = await reloaded.getConfig()
    expect(cfg.showUseCount).toBe(false)
    expect(cfg.showGroupSummary).toBe(false)
    expect(cfg.showUseTime).toBeUndefined()
  })

  // ---------------------------------------------------- schema 迁移
  it('migrates a legacy v1 file: origins become sources, scenes are dropped', async () => {
    await writeFile(file, JSON.stringify({
      version: 1,
      disabled: [{ name: 'a', path: '/tmp/a.md.disabled', root: 'user-dsh', disabledAt: 1 }],
      origins: { docx: 'anthropics/skills', pdf: 'anthropics/skills' },
      scenes: [{ id: 's1', name: '角色', skillNames: ['docx'] }],
    }), 'utf8')
    expect(await store.listDisabled()).toHaveLength(1)
    const sources = await store.listSources()
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ repo: 'anthropics/skills', commitSha: '', skills: ['docx', 'pdf'] })
    expect(await store.listOrigins()).toEqual({ docx: 'anthropics/skills', pdf: 'anthropics/skills' })
    // scenes 被丢弃：迁移后首次写入持久化时不再保留
    await store.addMarketSource('new/repo')
    const raw = JSON.parse(await readFile(file, 'utf8')) as { scenes?: unknown[]; marketSources?: unknown[] }
    expect(raw.scenes).toBeUndefined()
    expect(raw.marketSources).toEqual([{ repo: 'new/repo' }])
  })

  it('preserves a newer schema instead of overwriting it', async () => {
    const newer = JSON.stringify({ version: 99, disabled: [{ name: 'a', path: '/tmp/a.md.disabled', root: 'user-dsh', disabledAt: 1 }] })
    await writeFile(file, newer, 'utf8')
    const fresh = new SkillHubStore(file)
    expect(await fresh.listDisabled()).toEqual([])
    await expect(fresh.addDisabled({ name: 'b', description: '', path: '/tmp/b.md.disabled', root: 'user-dsh', disabledAt: 2 }))
      .rejects.toThrow(/newer schema/)
    // Downgrading the plugin must not irreversibly erase the newer state.
    expect(await readFile(file, 'utf8')).toBe(newer)
  })

  it('hydrates every config field instead of dropping the stats/token keys', async () => {
    await writeFile(file, JSON.stringify({
      version: 4,
      config: {
        enabled: false,
        announceToAgent: false,
        dotModelColor: '#112233',
        dotUserColor: '#445566',
        showUseCount: false,
        showUseTime: false,
        showGroupSummary: false,
        statsWindowDays: 30,
        statsScanMinutes: 15,
        githubToken: 'token-12345678',
      },
    }), 'utf8')
    expect(await store.getConfig()).toMatchObject({
      enabled: false,
      dotModelColor: '#112233',
      statsWindowDays: 30,
      statsScanMinutes: 15,
      githubToken: 'token-12345678',
    })
  })

  it('keeps an empty root through a reload (repo-root skill), still coercing a corrupt one', async () => {
    // 空 root 是「技能在仓库根」的合法取值：装载时把它改写成 skills 会让来源
    // 对不上任何 blob，下一次「检查更新」就会把技能当成被上游删除 → 进回收站。
    await writeFile(file, JSON.stringify({
      version: 4,
      sources: [
        { repo: 'blader/humanizer', root: '', commitSha: 'sha-1', skills: ['humanizer'], manifest: { 'SKILL.md': 900 } },
        { repo: 'a/b', root: '.hidden', commitSha: 'sha-2', skills: ['x'] },
      ],
    }), 'utf8')
    const sources = await store.listSources()
    expect(sources.find((s) => s.repo === 'blader/humanizer')?.root).toBe('')
    // 损坏的 root 仍然回落到默认根。
    expect(sources.find((s) => s.repo === 'a/b')?.root).toBe('skills')
    // 写盘-再读一次仍然保持空 root。
    await store.addMarketSource('new/repo')
    const reloaded = new SkillHubStore(file)
    expect((await reloaded.listSources()).find((s) => s.repo === 'blader/humanizer')?.root).toBe('')
  })

  it('keeps the origin of a trashed repo-root skill', async () => {
    await writeFile(file, JSON.stringify({
      version: 4,
      trash: [{ name: 'humanizer', path: '/tmp/trash/humanizer', movedAt: 1, origin: { repo: 'blader/humanizer', root: '', commitSha: 'sha-1' } }],
    }), 'utf8')
    const entry = (await store.listTrash()).find((e) => e.name === 'humanizer')
    // 空 root 曾被 sanitizer 丢掉整个 origin → 恢复后技能会变成「个人技能」。
    expect(entry?.origin).toMatchObject({ repo: 'blader/humanizer', root: '' })
  })

  it('migrates a v3 file (no skillStats) and persists a checkpoint round-trip at v4', async () => {
    // v3 旧文件：无 skillStats 字段 → 装载后检查点为空，写盘时版本升到当前。
    await writeFile(file, JSON.stringify({
      version: 3,
      disabled: [],
      tags: [{ id: 't1', name: '通用', skillNames: [], default: true }],
    }), 'utf8')
    expect(await store.getSkillStatsState()).toBeUndefined()
    const checkpoint = {
      windowDays: 0,
      frozenBefore: 1000,
      frozenSessions: { 'session-a': { createdAt: 900, counts: { tdd: { count: 7, lastUsed: 900 }, 'code-review': { count: 2, lastUsed: 800 } } } },
      lastFullReconcile: 1234,
    }
    await store.saveSkillStatsState(checkpoint)
    // 新实例读回一致（含深拷贝的 frozenTotals）。
    const reloaded = new SkillHubStore(file)
    expect(await reloaded.getSkillStatsState()).toEqual(checkpoint)
    const raw = JSON.parse(await readFile(file, 'utf8')) as { version: number; skillStats?: unknown }
    expect(raw.version).toBe(4)
    expect(raw.skillStats).toEqual(checkpoint)
  })

  it('drops a corrupt skillStats bucket instead of trusting bad counts', async () => {
    await writeFile(file, JSON.stringify({
      version: 4,
      disabled: [],
      skillStats: { windowDays: 'x', frozenBefore: true, lastFullReconcile: false, frozenSessions: { bad: { createdAt: 'y', counts: [] } } },
    }), 'utf8')
    expect(await store.getSkillStatsState()).toBeUndefined()
  })

  it('persists coldRevisions round-trip and drops corrupt revision entries', async () => {
    await writeFile(file, JSON.stringify({
      version: 4,
      disabled: [],
      skillStats: {
        windowDays: 14,
        frozenBefore: 1000,
        frozenSessions: {},
        lastFullReconcile: 1234,
        coldRevisions: {
          good: { rev: 'r1', createdAt: 900, counts: { tdd: { count: 3, lastUsed: 900 } } },
          'bad-rev': { rev: 42, createdAt: 900, counts: {} },
          'bad-counts': { rev: 'r1', createdAt: 900, counts: { tdd: { count: 'many', lastUsed: 1 } } },
        },
      },
    }), 'utf8')
    // 好条目保留并写盘回读一致；坏条目被清洗（重读一次即可恢复）。
    expect(await store.getSkillStatsState()).toEqual({
      windowDays: 14,
      frozenBefore: 1000,
      frozenSessions: {},
      lastFullReconcile: 1234,
      coldRevisions: {
        good: { rev: 'r1', createdAt: 900, counts: { tdd: { count: 3, lastUsed: 900 } } },
        'bad-counts': { rev: 'r1', createdAt: 900, counts: {} },
      },
    })
  })

  it('persists a marketStats snapshot round-trip and drops corrupt buckets', async () => {
    expect(await store.getMarketStatsState()).toBeUndefined()
    const snapshot = { fetchedAt: 9999, stats: { 'a/b': { stars: 1500, downloads: 50 } } }
    await store.saveMarketStatsState(snapshot)
    const reloaded = new SkillHubStore(file)
    expect(await reloaded.getMarketStatsState()).toEqual(snapshot)
    const raw = JSON.parse(await readFile(file, 'utf8')) as { marketStats?: unknown }
    expect(raw.marketStats).toEqual(snapshot)
    // 坏桶只丢 marketStats，不影响其它字段。
    await writeFile(file, JSON.stringify({
      version: 4,
      disabled: [],
      marketStats: { fetchedAt: 'x', stats: { 'a/b': { stars: 'many', downloads: null } } },
    }), 'utf8')
    const fresh = new SkillHubStore(file)
    expect(await fresh.getMarketStatsState()).toBeUndefined()
  })

  // ------------------------------------------------- 拖拽排序（order）
  // 这两个方法此前被 store.ts 的单文件覆盖率平均值掩盖，从未被直接测过：
  // 它们写的是纯顺序数组，改错不会让任何功能报错，只会让用户拖完重开又乱。
  it('persists collection order across reloads, dropping blanks and duplicates', async () => {
    expect(await store.getCollectionOrder()).toEqual([])
    const saved = await store.reorderCollections(['col:b', '', 'col:a', 'col:b'])
    expect(saved).toEqual(['col:b', 'col:a'])
    expect(await new SkillHubStore(file).getCollectionOrder()).toEqual(['col:b', 'col:a'])
  })

  it('persists source group order across reloads, dropping blanks and duplicates', async () => {
    expect(await store.getSourceGroupOrder()).toEqual([])
    const saved = await store.reorderSourceGroups(['project', 'col:x', 'project'])
    expect(saved).toEqual(['project', 'col:x'])
    expect(await new SkillHubStore(file).getSourceGroupOrder()).toEqual(['project', 'col:x'])
  })

  it('reorders tags and rejects a mismatched, duplicated, or unknown id list', async () => {
    const first = await store.saveTag({ name: 'first' })
    const second = await store.saveTag({ name: 'second' })
    const def = (await store.getDefaultTag())!

    // 三个 tag（含默认）必须全部出现，且顺序就是传入顺序。
    const desired = [second.id, def.id, first.id]
    const reordered = await store.reorderTags(desired)
    expect(reordered.map((t) => t.id)).toEqual(desired)
    expect((await new SkillHubStore(file).listTags()).map((t) => t.id)).toEqual(desired)

    // 长度不符（漏一个）
    await expect(store.reorderTags([def.id])).rejects.toThrow(/length mismatch/)
    // 重复 id（长度对但内容重）
    await expect(store.reorderTags([def.id, def.id, def.id])).rejects.toThrow(/duplicate tag id/)
    // 未知 id（长度对但有个不存在的）
    await expect(store.reorderTags([def.id, first.id, 'missing-tag'])).rejects.toThrow(/tag not found/)
    // 失败不得改坏已保存顺序。
    expect((await store.listTags()).map((t) => t.id)).toEqual(desired)
  })

  // ------------------------------------------------ 首次出现时间（firstSeen）
  it('records first-seen times once and reloads them', async () => {
    expect(await store.listFirstSeen()).toEqual({})
    await store.recordFirstSeen([{ name: 'a', at: 100 }, { name: 'b', at: 200 }])
    // 已有条目永不被后来的时间覆盖（复制/重装后的新时间不能改写首见时间）。
    await store.recordFirstSeen([{ name: 'a', at: 999 }, { name: 'c', at: 300 }])
    expect(await new SkillHubStore(file).listFirstSeen()).toEqual({ a: 100, b: 200, c: 300 })
    // 全是已有条目时不重复写盘。
    const before = await readFile(file, 'utf8')
    await store.recordFirstSeen([{ name: 'a', at: 12345 }])
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('drops corrupt first-seen entries without losing the rest of the table', async () => {
    await writeFile(file, JSON.stringify({
      version: STORE_VERSION,
      disabled: [],
      firstSeen: { good: 100, blank: '', neg: -1, text: 'x', nul: null },
    }), 'utf8')
    expect(await new SkillHubStore(file).listFirstSeen()).toEqual({ good: 100 })
  })

  // ----------------------------------------------------- 个人备注（notes）
  it('persists personal notes, trims them, clears on empty, and skips no-op writes', async () => {
    expect(await store.listNotes()).toEqual({})
    expect(await store.setNote('demo-skill', '  先别删  ')).toBe('先别删')
    expect(await store.getNote('demo-skill')).toBe('先别删')
    expect(await new SkillHubStore(file).listNotes()).toEqual({ 'demo-skill': '先别删' })
    // 相同内容不重复写盘。
    const before = await readFile(file, 'utf8')
    expect(await store.setNote('demo-skill', '先别删')).toBe('先别删')
    expect(await readFile(file, 'utf8')).toBe(before)
    // 清空 = 删除条目。
    expect(await store.setNote('demo-skill', '   ')).toBe('')
    expect(await store.getNote('demo-skill')).toBeUndefined()
    expect(await new SkillHubStore(file).listNotes()).toEqual({})
    // 空技能名拒绝写入。
    await expect(store.setNote('  ', 'x')).rejects.toThrow(/must not be empty/)
  })

  it('drops corrupt note entries without losing the rest of the table', async () => {
    await writeFile(file, JSON.stringify({
      version: STORE_VERSION,
      disabled: [],
      notes: { good: '  keep me  ', blank: '   ', bad: 42, nil: null },
    }), 'utf8')
    expect(await new SkillHubStore(file).listNotes()).toEqual({ good: 'keep me' })
  })

  // ------------------------------------------- 不可读 sidecar（非 ENOENT）
  it('refuses to write when the sidecar path is not a readable file (e.g. a directory)', async () => {
    const blockedFile = join(dir, 'sidecar-is-a-dir.json')
    await mkdir(blockedFile, { recursive: true })
    const blocked = new SkillHubStore(blockedFile)
    expect(await blocked.listDisabled()).toEqual([])
    await expect(blocked.addDisabled({ name: 'x', description: '', path: '/tmp/x.md.disabled', root: 'user-dsh', disabledAt: 1 }))
      .rejects.toThrow(/unreadable/)
  })

})
