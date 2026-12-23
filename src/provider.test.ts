import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SkillProviderControl } from '@deepseek-ai/dsh-skill'
import { SkillHubProvider } from './provider.ts'
import { createSkill } from './skillfs.ts'

/** A control stub plus its invalidate spy; the timer is unref'd and harmless. */
function makeProvider(home: string, overrides: () => Promise<ReadonlySet<string>> = async () => new Set(), onChange?: () => void): { provider: SkillHubProvider; invalidate: ReturnType<typeof vi.fn> } {
  const invalidate = vi.fn()
  const control: SkillProviderControl = {
    signal: new AbortController().signal,
    invalidate,
  }
  return { provider: new SkillHubProvider(control, home, overrides, onChange), invalidate }
}

describe('SkillHubProvider', () => {
  let dir: string
  let home: string
  let agentsHome: string
  const originalAgentsHome = process.env.DSH_AGENTS_HOME

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-skill-hub-provider-'))
    home = join(dir, 'home')
    agentsHome = join(dir, 'agents-home')
    process.env.DSH_AGENTS_HOME = agentsHome
    await mkdir(join(home, 'skills'), { recursive: true })
    await mkdir(join(agentsHome, 'skills'), { recursive: true })
  })

  afterEach(async () => {
    if (originalAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = originalAgentsHome
    await rm(dir, { recursive: true, force: true })
  })

  it('lists user-root skills with official ranks, sources, and invocation', async () => {
    await createSkill('user-dsh', 'alpha-skill', 'Alpha', home)
    await createSkill('user-agents', 'beta-skill', 'Beta', home)
    const { provider } = makeProvider(home)
    const candidates = await provider.list({})
    const alpha = candidates.find((candidate) => candidate.name === 'alpha-skill')
    const beta = candidates.find((candidate) => candidate.name === 'beta-skill')
    expect(alpha).toMatchObject({ source: 'user-dsh', rank: 400, provider: 'skill-hub', description: 'Alpha' })
    expect(alpha?.invocation).toEqual({ modelInvocable: true, userInvocable: true })
    expect(alpha?.path).toContain('alpha-skill')
    expect(beta).toMatchObject({ source: 'user-agents', rank: 500 })
  })

  it('skips broken skills in list (they surface in diagnostics instead)', async () => {
    await createSkill('user-dsh', 'good-skill', 'Good', home)
    await writeFile(join(home, 'skills', 'broken.md'), '# no frontmatter', 'utf8')
    const candidates = await makeProvider(home).provider.list({})
    expect(candidates.map((candidate) => candidate.name)).toEqual(['good-skill'])
  })

  it('includes project roots when a cwd is given', async () => {
    const project = join(dir, 'project')
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, '.dsh', 'skills', 'proj-skill'), { recursive: true })
    await writeFile(
      join(project, '.dsh', 'skills', 'proj-skill', 'SKILL.md'),
      '---\nname: proj-skill\ndescription: Project\n---\n\nBody',
      'utf8',
    )
    const { provider } = makeProvider(home)
    const withCwd = await provider.list({ cwd: join(project, 'sub', 'dir') })
    const candidate = withCwd.find((entry) => entry.name === 'proj-skill')
    expect(candidate).toMatchObject({ source: 'project-dsh', rank: 100 })
    const withoutCwd = await provider.list({})
    expect(withoutCwd.find((entry) => entry.name === 'proj-skill')).toBeUndefined()
  })

  it('get() resolves a body without the frontmatter block', async () => {
    await createSkill('user-dsh', 'demo-skill', 'Demo', home)
    const { provider } = makeProvider(home)
    const candidate = (await provider.list({})).find((entry) => entry.name === 'demo-skill')
    expect(candidate).toBeDefined()
    const definition = await provider.get(candidate!)
    expect(definition).toBeDefined()
    expect(definition?.content).not.toContain('---')
    expect(definition?.content).toContain('# demo-skill')
    expect(definition?.resourceBase).toEqual({ kind: 'directory', path: join(home, 'skills', 'demo-skill') })
  })

  it('ignores frontmatter sets (sets grouping was removed)', async () => {
    const dirPath = join(home, 'skills', 'grouped-skill')
    await mkdir(dirPath, { recursive: true })
    await writeFile(join(dirPath, 'SKILL.md'), '---\nname: grouped-skill\ndescription: Grouped\nsets: [engineering, tooling]\n---\n\nBody', 'utf8')
    const { provider } = makeProvider(home)
    const candidate = (await provider.list({})).find((entry) => entry.name === 'grouped-skill')
    expect(candidate?.metadata).toBeUndefined()
  })

  it('flips modelInvocable off for overridden paths and keeps the body reachable', async () => {
    await createSkill('user-dsh', 'alpha-skill', 'Alpha', home)
    // 项目技能停用的真实形态：按发现文件路径记录，命中的条目模型不可调，
    // 用户 `/name` 保留 —— WorkBuddy 的 disableModelInvocation 同语义。
    const overridden = new Set([join(home, 'skills', 'alpha-skill', 'SKILL.md')])
    const { provider } = makeProvider(home, async () => overridden)
    const candidate = (await provider.list({})).find((entry) => entry.name === 'alpha-skill')!
    expect(candidate.invocation).toEqual({ modelInvocable: false, userInvocable: true })
    const definition = await provider.get(candidate)
    expect(definition?.invocation).toEqual({ modelInvocable: false, userInvocable: true })
    expect(definition?.content).toContain('# alpha-skill')
  })

  it('leaves paths outside the override set untouched', async () => {
    await createSkill('user-dsh', 'alpha-skill', 'Alpha', home)
    const { provider } = makeProvider(home, async () => new Set([join(home, 'skills', 'other', 'SKILL.md')]))
    const candidate = (await provider.list({})).find((entry) => entry.name === 'alpha-skill')!
    expect(candidate.invocation).toEqual({ modelInvocable: true, userInvocable: true })
  })

  it('invalidate() forwards to the registry control', async () => {
    const { provider, invalidate } = makeProvider(home)
    expect(invalidate).not.toHaveBeenCalled()
    provider.invalidate()
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  it('notifies onChange when the first skill appears under an initially empty root', async () => {
    const onChange = vi.fn()
    const { provider, invalidate } = makeProvider(home, async () => new Set(), onChange)
    // Let the constructor's initial watch settle on an empty root (both roots
    // exist but carry no skill entries, so the fingerprint is '').
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(onChange).not.toHaveBeenCalled()
    await createSkill('user-dsh', 'first-skill', 'First', home)
    await (provider as unknown as { checkRoots(): Promise<void> }).checkRoots()
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    // Unchanged scan stays quiet.
    await (provider as unknown as { checkRoots(): Promise<void> }).checkRoots()
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('get() returns undefined for a vanished file', async () => {
    await createSkill('user-dsh', 'ghost-skill', 'Ghost', home)
    const { provider } = makeProvider(home)
    const candidate = (await provider.list({})).find((entry) => entry.name === 'ghost-skill')!
    await rm(join(home, 'skills', 'ghost-skill'), { recursive: true, force: true })
    expect(await provider.get(candidate)).toBeUndefined()
  })

  it('logs an unreadable root once instead of rejecting (no unhandled rejection)', async () => {
    // 根目录不可读（EACCES/ENOTDIR）时 scanRoot 会抛错；watch() 必须吞掉并留痕，
    // 否则构造时与每 5 秒的定时器都会产生未处理拒绝。
    await rm(join(home, 'skills'), { recursive: true, force: true })
    await writeFile(join(home, 'skills'), 'not a directory', 'utf8')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      makeProvider(home)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('skill root watch failed')
    } finally {
      warn.mockRestore()
    }
  })
})
