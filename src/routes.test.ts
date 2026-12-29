import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import type { SkillDefinition, SkillSummary } from '@deepseek-ai/dsh-skill'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hostTrustFence, makeRoutes, type SkillHubRouteDeps } from './routes.ts'
import { hashSkillAt } from './skillfs.ts'
import { importJobs, lastMarketCheck, lastSourceCheck } from './routes/route-state.ts'
import { SkillHubStore, STORE_VERSION, statePath } from './store.ts'
import { SKILL_HUB_API, SKILL_HUB_API_ROOT, SKILL_HUB_WRITE_HEADER, SKILL_HUB_WRITE_VALUE, type CatalogResponse, type ConfigResponse, type ErrorResponse, type ForeignImportResponse, type ForeignListResponse, type HubConfig, type SkillDetail, type ZipImportResponse } from './protocol.ts'

/** Minimal response double recording status/headers/body. */
class FakeResponse {
  status = 0
  headers: Record<string, string> = {}
  body = ''
  writeHead(status: number, headers?: Record<string, string>): void {
    this.status = status
    if (headers !== undefined) this.headers = headers
  }
  end(chunk?: string): void {
    this.body = chunk ?? ''
  }
  json(): unknown {
    try { return JSON.parse(this.body) } catch { return undefined }
  }
}

/** Minimal request double (loopback by default; body available for POST). */
function fakeReq(method: string, url = '/', body?: unknown, remoteAddress = '127.0.0.1', host = '127.0.0.1:3080', headers: Record<string, string> = {}): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url,
    headers: {
      host,
      // 写接口要求插件标记头。要断言「缺失即 403」时，用 headers 把它覆盖掉。
      ...(method === 'POST' ? { [SKILL_HUB_WRITE_HEADER]: SKILL_HUB_WRITE_VALUE } : {}),
      ...headers,
    },
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  } as unknown as IncomingMessage
}

/** One registry summary with sane defaults. */
function summary(overrides: Partial<SkillSummary> = {}): SkillSummary {
  return {
    name: 'demo-skill',
    description: 'demo',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'user-dsh',
    provider: 'filesystem',
    ...overrides,
  }
}

/** One loaded definition with sane defaults. */
function definition(overrides: Partial<SkillDefinition> = {}): SkillDefinition {
  return {
    ...summary(overrides),
    content: 'body',
    ...overrides,
  }
}

/** Stub global fetch by URL pattern; callers register respond(urlSubstring, Response). */
function stubFetch(routes: Array<[pattern: string, response: Response | (() => Response)]>): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
    for (const [pattern, response] of routes) {
      // GitHub 客户端传字符串，skills.sh 客户端传 URL 对象；统一转成字符串再匹配。
      if (String(url).includes(pattern)) return typeof response === 'function' ? response() : response
    }
    return new Response('unexpected url: ' + String(url), { status: 599 })
  }))
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * 手工拼一个 ZIP（store 方法即可，读取器的 deflate 路径由 zip.test.ts 覆盖）。
 * 需要「格式是真的」但「内容可控」，所以构造独立于被测代码。
 */
function makeZip(files: Array<{ path: string; data: string }>): Buffer {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8')
    const data = Buffer.from(file.data, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    chunks.push(local, name, data)

    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE((3 << 8) | 20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0, 8)
    header.writeUInt16LE(0, 10)
    header.writeUInt32LE(data.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)

    offset += local.length + name.length + data.length
  }
  const directory = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, directory, eocd])
}

/** 二进制请求替身：不走 JSON，直接把 zip 字节当请求体。 */
function fakeZipReq(url: string, body: Buffer): IncomingMessage {
  return {
    method: 'POST',
    url,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/zip', [SKILL_HUB_WRITE_HEADER]: SKILL_HUB_WRITE_VALUE },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield body
    },
  } as unknown as IncomingMessage
}

/** One skill's SKILL.md frontmatter block. */
function manifest(name: string, description = 'demo skill'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\nbody\n`
}

describe('skill-hub routes', () => {
  let dir: string
  let home: string
  let store: SkillHubStore
  let skills: SkillHubRouteDeps['skills']
  let deps: SkillHubRouteDeps

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-skill-hub-routes-'))
    home = join(dir, 'home')
    await mkdir(join(home, 'skills'), { recursive: true })
    store = new SkillHubStore(statePath(home))
    skills = {
      snapshot: async () => ({ skills: [], complete: true }),
      get: async () => undefined,
    }
    deps = { skills, store, home, userHome: dir }
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  /** 按路径取路由（避免数组解构的位置脆弱性）。 */
  function routeFor(path: string) {
    const route = makeRoutes(deps).find((r) => r.path === path)
    if (route === undefined) throw new Error('route not found: ' + path)
    return route
  }

  /**
   * 等一个 repo 导入 job 落地。
   *
   * 原来每处都写死「20 × 50ms = 1 秒」的窗口：判定逻辑没错，是等待窗口太窄，
   * 慢机器 / 冷缓存下会误报 `running`（换 dsh 依赖树后实测复现）。改成条件
   * 驱动：成了立即返回，超时才失败并带出最后一次进度。
   */
  async function waitForImportJob(jobId: string): Promise<import('./protocol.ts').RepoImportProgressResponse> {
    let last: import('./protocol.ts').RepoImportProgressResponse | undefined
    await vi.waitFor(async () => {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImportProgress).handler(fakeReq('GET', `${SKILL_HUB_API.repoImportProgress}?jobId=${jobId}`), res as never)
      expect(res.status).toBe(200)
      last = res.json() as import('./protocol.ts').RepoImportProgressResponse
      if (last.status === 'running') throw new Error('import job still running')
    }, { timeout: 10_000, interval: 25 })
    return last!
  }

  it('rejects non-loopback requests with the literal fallback when no host fence is wired', async () => {
    // deps 里没有 fence（非 web 宿主、单测）⇒ 退回历史的字面回环判定。
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog, undefined, '10.0.0.5'), res as never)
    expect(res.status).toBe(403)
    expect(res.json()).toEqual({ error: 'forbidden: untrusted authority' })
  })

  it('refuses a POST without the plugin marker header, and still answers 405 before it', async () => {
    // 跨站页面能伪造的东西很多，但伪造不出一个自定义头；缺头一律 403。
    const missing = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle)
      .handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'demo-skill', enabled: false }, '127.0.0.1', '127.0.0.1:3080', { [SKILL_HUB_WRITE_HEADER]: '' }), missing as never)
    expect(missing.status).toBe(403)
    expect(String((missing.json() as { error: string }).error)).toContain(SKILL_HUB_WRITE_HEADER)

    // 方法检查在前：DELETE 得到的是 405 而不是「缺头」，诊断才指向真正的问题。
    const wrongMethod = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle)
      .handler(fakeReq('DELETE', SKILL_HUB_API.toggle), wrongMethod as never)
    expect(wrongMethod.status).toBe(405)

    // GET 不受影响。
    const read = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), read as never)
    expect(read.status).toBe(200)

    // 兜底路由豁免：拼错路径的 POST 必须回 404 且带路径名，不能被缺头拦成 403
    // —— 把拼写问题读成鉴权失败，正是这条兜底路由当初要消除的误判。
    const unknownPath = SKILL_HUB_API_ROOT + '/nope'
    const fallback = makeRoutes(deps).find((route) => route.kind === 'prefix' && route.path === SKILL_HUB_API_ROOT)
    const unknown = new FakeResponse()
    await fallback?.handler(fakeReq('POST', unknownPath, undefined, '127.0.0.1', '127.0.0.1:3080', { [SKILL_HUB_WRITE_HEADER]: '' }), unknown as never)
    expect(unknown.status).toBe(404)
    expect(String((unknown.json() as { error: string }).error)).toContain(unknownPath)
  })

  it('imports a single-skill zip into the user root', async () => {
    const zip = makeZip([
      { path: 'SKILL.md', data: manifest('zip-one') },
      { path: 'scripts/run.sh', data: 'echo hi\n' },
    ])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.importZip).handler(fakeZipReq(SKILL_HUB_API.importZip, zip), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as ZipImportResponse
    expect(body.imported).toEqual(['zip-one'])
    expect(body.failed).toEqual([])
    expect(await readFile(join(home, 'skills', 'zip-one', 'SKILL.md'), 'utf8')).toContain('name: zip-one')
    expect(await readFile(join(home, 'skills', 'zip-one', 'scripts', 'run.sh'), 'utf8')).toBe('echo hi\n')
  })

  it('imports every skill of a collection package independently', async () => {
    const zip = makeZip([
      { path: 'alpha/SKILL.md', data: manifest('zip-a') },
      { path: 'alpha/ref.md', data: 'ref' },
      { path: 'beta/SKILL.md', data: manifest('zip-b') },
    ])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.importZip).handler(fakeZipReq(SKILL_HUB_API.importZip, zip), res as never)
    const body = res.json() as ZipImportResponse
    expect(body.imported.sort()).toEqual(['zip-a', 'zip-b'])
    expect(await readFile(join(home, 'skills', 'zip-a', 'ref.md'), 'utf8')).toBe('ref')
  })

  it('refuses a zip skill with a blocking audit finding and leaves nothing on disk', async () => {
    const zip = makeZip([{ path: 'SKILL.md', data: manifest('zip-bad').replace('body', 'hidden \u001B[31mred') }])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.importZip).handler(fakeZipReq(SKILL_HUB_API.importZip, zip), res as never)
    const body = res.json() as ZipImportResponse
    expect(body.imported).toEqual([])
    expect(body.failed).toHaveLength(1)
    expect(body.failed[0]?.error).toContain('content audit')
    await expect(access(join(home, 'skills', 'zip-bad'))).rejects.toBeTruthy()
  })

  it('skips a name that is already enabled on disk instead of overwriting it', async () => {
    await mkdir(join(home, 'skills', 'zip-dup'), { recursive: true })
    await writeFile(join(home, 'skills', 'zip-dup', 'SKILL.md'), manifest('zip-dup'))
    const zip = makeZip([{ path: 'SKILL.md', data: manifest('zip-dup') }])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.importZip).handler(fakeZipReq(SKILL_HUB_API.importZip, zip), res as never)
    const body = res.json() as ZipImportResponse
    expect(body.imported).toEqual([])
    expect(body.skipped).toEqual([{ name: 'zip-dup', reason: 'a skill with this name already exists' }])
  })

  it('answers 400 for a non-zip body and for an archive without SKILL.md', async () => {
    const notZip = new FakeResponse()
    await routeFor(SKILL_HUB_API.importZip).handler(fakeZipReq(SKILL_HUB_API.importZip, Buffer.from('not a zip at all, just text')), notZip as never)
    expect(notZip.status).toBe(400)

    const noSkill = new FakeResponse()
    await routeFor(SKILL_HUB_API.importZip)
      .handler(fakeZipReq(SKILL_HUB_API.importZip, makeZip([{ path: 'readme.md', data: 'nothing here' }])), noSkill as never)
    expect(noSkill.status).toBe(400)
    expect(String((noSkill.json() as { error: string }).error)).toContain('no skill')
  })

  it('proxies a skills.sh search and turns a bad query into 400', async () => {
    stubFetch([['skills.sh/api/search', jsonResponse({
      skills: [{ source: 'obra/superpowers', skillId: 'brainstorming', name: 'brainstorming', installs: 12 }],
    })]])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSkillsSh)
      .handler(fakeReq('GET', SKILL_HUB_API.marketSkillsSh + '?q=git'), res as never)
    expect(res.status).toBe(200)
    // id 缺失时按 source/skillId 合成，前端用它做去重键。
    expect((res.json() as { skills: unknown[] }).skills).toEqual([
      { id: 'obra/superpowers/brainstorming', source: 'obra/superpowers', skillId: 'brainstorming', name: 'brainstorming', installs: 12 },
    ])

    const bad = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSkillsSh)
      .handler(fakeReq('GET', SKILL_HUB_API.marketSkillsSh + '?q=a'), bad as never)
    expect(bad.status).toBe(400)
  })

  it('installs one skills.sh skill end to end and refuses one that fails the audit', async () => {
    stubFetch([['skills.sh/api/download', jsonResponse({
      files: [{ path: 'SKILL.md', contents: '---\nname: sh-installed\ndescription: demo\n---\nbody' }, { path: 'notes.md', contents: 'n' }],
    })]])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSkillsShInstall)
      .handler(fakeReq('POST', SKILL_HUB_API.marketSkillsShInstall, { source: 'obra/superpowers', skillId: 'brainstorming' }), res as never)
    expect(res.status).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, status: 'installed', name: 'sh-installed' })
    expect(await readFile(join(home, 'skills', 'sh-installed', 'notes.md'), 'utf8')).toBe('n')

    // 阻断级内容：落进 failed 且磁盘上不留目录。两条安装路径共用同一套审计。
    stubFetch([['skills.sh/api/download', jsonResponse({
      files: [{ path: 'SKILL.md', contents: '---\nname: sh-evil\ndescription: demo\n---\nbody \u001B[31mred' }],
    })]])
    const blocked = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSkillsShInstall)
      .handler(fakeReq('POST', SKILL_HUB_API.marketSkillsShInstall, { source: 'o/r', skillId: 's' }), blocked as never)
    const body = blocked.json() as { status: string; error: string }
    expect(body.status).toBe('failed')
    expect(body.error).toContain('content audit')
    await expect(access(join(home, 'skills', 'sh-evil'))).rejects.toBeTruthy()
  })

  it('lists project-level foreign skills from a registered workspace and imports one into the project .dsh/skills', async () => {
    // 造一个项目：`.git` 标记 + 别家 agent 放的技能。
    const project = join(dir, 'proj')
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, '.claude', 'skills', 'proj-skill'), { recursive: true })
    await writeFile(join(project, '.claude', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\ndescription: Lives in the repo\n---\nbody\n')
    // 宿主登记的工作区清单：projectRoot 从这里推，前端不传。
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: project, title: 'proj' } } },
    }))

    const list = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreign).handler(fakeReq('GET', SKILL_HUB_API.foreign), list as never)
    expect(list.status).toBe(200)
    const body = list.json() as ForeignListResponse
    expect(body.projectRoots.map((entry) => entry.root)).toEqual([project])
    const entry = body.skills.find((skill) => skill.name === 'proj-skill')
    expect(entry).toMatchObject({ scope: 'project', projectRoot: project, existing: false })

    const imported = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreignImport)
      .handler(fakeReq('POST', SKILL_HUB_API.foreignImport, {
        items: [{ agent: 'claude-code', name: 'proj-skill', scope: 'project', projectRoot: project }],
      }), imported as never)
    expect(imported.status).toBe(200)
    expect((imported.json() as ForeignImportResponse).imported).toEqual(['proj-skill'])
    expect(await readFile(join(project, '.dsh', 'skills', 'proj-skill', 'SKILL.md'), 'utf8')).toContain('name: proj-skill')

    // 项目级条目现在标为已存在，且按项目根判（用户级根里没有它）。
    const again = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreign).handler(fakeReq('GET', SKILL_HUB_API.foreign), again as never)
    const second = (again.json() as ForeignListResponse).skills.find((skill) => skill.name === 'proj-skill')
    expect(second?.existing).toBe(true)
  })

  it('rejects a project-level import whose projectRoot is not one of the registered workspaces', async () => {
    const imported = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreignImport)
      .handler(fakeReq('POST', SKILL_HUB_API.foreignImport, {
        items: [{ agent: 'claude-code', name: 'proj-skill', scope: 'project', projectRoot: '/somewhere/else' }],
      }), imported as never)
    expect(imported.status).toBe(200)
    const body = imported.json() as ForeignImportResponse
    expect(body.imported).toEqual([])
    expect(body.failed[0]?.error).toContain('unknown project root')
  })

  it('toggles a project skill via invocation override and never touches its file', async () => {
    const project = join(dir, 'proj')
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, '.dsh', 'skills', 'proj-toggle'), { recursive: true })
    const skillFile = join(project, '.dsh', 'skills', 'proj-toggle', 'SKILL.md')
    await writeFile(skillFile, '---\nname: proj-toggle\ndescription: Lives in the repo\n---\nbody\n')
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: project, title: 'proj' } } },
    }))
    // 项目技能来自宿主 registry：stub 返回带 path 的条目（override 的 key）。
    deps.skills = {
      snapshot: async () => ({
        skills: [{ name: 'proj-toggle', description: 'p', invocation: { modelInvocable: true, userInvocable: true }, source: 'project-dsh', provider: 'skill-hub', path: skillFile } as never],
        complete: true,
      }),
      get: async () => ({ name: 'proj-toggle', description: 'p', invocation: { modelInvocable: true, userInvocable: true }, source: 'project-dsh', provider: 'skill-hub', path: skillFile, content: 'body' } as never),
    }

    const off = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'proj-toggle', cwd: project }), off as never)
    expect(off.status).toBe(200)
    // 文件一个字节没动：改名的停用方式会污染用户的 git 仓库。
    expect(await readFile(skillFile, 'utf8')).toContain('name: proj-toggle')
    expect(await deps.store.listInvocationOverrides()).toHaveLength(1)

    // catalog 报 modelOverride，UI 据此显示开关状态。
    const cat = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), cat as never)
    expect((cat.json() as { skills: Array<{ modelOverride?: boolean }> }).skills[0]?.modelOverride).toBe(true)

    const on = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'proj-toggle', enabled: true, cwd: project }), on as never)
    expect(on.status).toBe(200)
    expect(await deps.store.listInvocationOverrides()).toEqual([])
  })

  it('does not let a same-name user disabled record hijack a project skill toggle', async () => {
    const project = join(dir, 'proj-hijack')
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, '.dsh', 'skills', 'proj-toggle'), { recursive: true })
    const skillFile = join(project, '.dsh', 'skills', 'proj-toggle', 'SKILL.md')
    await writeFile(skillFile, '---\nname: proj-toggle\ndescription: Lives in the repo\n---\nbody\n')
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: project, title: 'proj-hijack' } } },
    }))
    deps.skills = {
      snapshot: async () => ({ skills: [], complete: true }),
      get: async () => ({ name: 'proj-toggle', description: 'p', invocation: { modelInvocable: true, userInvocable: true }, source: 'project-dsh', provider: 'skill-hub', path: skillFile, content: 'body' } as never),
    }

    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'proj-toggle', enabled: false, cwd: project }), new FakeResponse() as never)
    expect(await deps.store.listInvocationOverrides()).toHaveLength(1)

    // A user-level disabled record with the same name must stay untouched.
    const disabledPath = join(home, 'skills', 'proj-toggle', 'SKILL.md.disabled')
    await mkdir(dirname(disabledPath), { recursive: true })
    await writeFile(disabledPath, '---\nname: proj-toggle\ndescription: user copy\n---\n')
    await deps.store.addDisabled({ name: 'proj-toggle', description: 'user copy', path: disabledPath, root: 'user-dsh', disabledAt: Date.now() })

    const on = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'proj-toggle', enabled: true, cwd: project }), on as never)
    expect(on.status).toBe(200)
    expect(await deps.store.listInvocationOverrides()).toEqual([])
    expect(await deps.store.getDisabled('proj-toggle')).toBeDefined()
    // The project file was never renamed; the user disabled file still exists.
    expect(await readFile(skillFile, 'utf8')).toContain('name: proj-toggle')
    expect(await readFile(disabledPath, 'utf8')).toContain('user copy')
  })

  it('keeps same-named workspace skills independent across toggles and returns the requesting view', async () => {
    const wsA = join(dir, 'ws-same-a')
    const wsB = join(dir, 'ws-same-b')
    const fileA = join(wsA, '.dsh', 'skills', 'dup', 'SKILL.md')
    const fileB = join(wsB, '.dsh', 'skills', 'dup', 'SKILL.md')
    for (const file of [fileA, fileB]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, '---\nname: dup\ndescription: Same name\n---\nbody\n')
    }
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { a: { title: 'Alpha', path: wsA }, b: { title: 'Beta', path: wsB } } },
    }))
    const projectEntry = (file: string, source: string): SkillSummary => ({
      ...summary({ name: 'dup', source, provider: 'skill-hub' }),
      path: file,
    } as SkillSummary)
    deps.skills = {
      snapshot: async (options?: { cwd?: string }) => {
        if (options?.cwd === wsA) return { skills: [projectEntry(fileA, 'project-dsh')], complete: true }
        if (options?.cwd === wsB) return { skills: [projectEntry(fileB, 'project-dsh')], complete: true }
        return { skills: [], complete: true }
      },
      get: async (name: string, options?: { cwd?: string }) => {
        if (name !== 'dup') return undefined
        if (options?.cwd === wsA) return definition({ name, source: 'project-dsh', path: fileA })
        if (options?.cwd === wsB) return definition({ name, source: 'project-dsh', path: fileB })
        return undefined
      },
    }

    // 停用 A：响应目录按 catalogCwd=wsA 只含 A 的行。
    const offA = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'dup', enabled: false, cwd: wsA, catalogCwd: wsA }), offA as never)
    expect(offA.status).toBe(200)
    const scopedA = offA.json() as { catalog: CatalogResponse }
    expect(scopedA.catalog.skills.filter((skill) => skill.name === 'dup')).toMatchObject([{ workspace: wsA, modelOverride: true }])
    expect(await deps.store.listInvocationOverrides()).toEqual([fileA])

    // 同名 B 仍可单独停用：幂等检查不能拿合并目录里第一行 A 的状态当 B。
    const offB = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'dup', enabled: false, cwd: wsB }), offB as never)
    expect(offB.status).toBe(200)
    const merged = offB.json() as { catalog: CatalogResponse }
    const mergedRows = merged.catalog.skills.filter((skill) => skill.name === 'dup')
    expect(mergedRows.map((skill) => [skill.workspace, skill.modelOverride])).toEqual([[wsA, true], [wsB, true]])
    expect((await deps.store.listInvocationOverrides()).sort()).toEqual([fileA, fileB].sort())

    // 再停用 A 已是目标状态：200 no-op，不产生额外写入。
    const again = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'dup', enabled: false, cwd: wsA, catalogCwd: wsA }), again as never)
    expect(again.status).toBe(200)
    expect(await deps.store.listInvocationOverrides()).toHaveLength(2)

    // 重新启用 B 只移除 B 的覆盖，A 保持停用。
    const onB = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'dup', enabled: true, cwd: wsB }), onB as never)
    expect(onB.status).toBe(200)
    expect(await deps.store.listInvocationOverrides()).toEqual([fileA])
  })

  it('toggles an external read-only skill via invocation override and never touches its file', async () => {
    const externalDir = join(dir, 'external', 'ext-toggle')
    await mkdir(externalDir, { recursive: true })
    const skillFile = join(externalDir, 'SKILL.md')
    await writeFile(skillFile, '---\nname: ext-toggle\ndescription: External skill\n---\nbody\n')
    const entry = { name: 'ext-toggle', description: 'External skill', invocation: { modelInvocable: true, userInvocable: true }, source: 'ccswitch', provider: 'dsh-skills-manager-external', path: skillFile } as never
    deps.skills = {
      snapshot: async () => ({ skills: [entry], complete: true }),
      get: async () => entry,
    }

    const off = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'ext-toggle', enabled: false }), off as never)
    expect(off.status).toBe(200)
    expect(await readFile(skillFile, 'utf8')).toContain('name: ext-toggle')
    expect(await deps.store.listInvocationOverrides()).toHaveLength(1)

    const on = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'ext-toggle', enabled: true }), on as never)
    expect(on.status).toBe(200)
    expect(await deps.store.listInvocationOverrides()).toEqual([])
  })

  it('answers 413 when a JSON body exceeds the 64 KiB cap', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, {
      name: 'demo-skill', enabled: false, padding: 'x'.repeat(70 * 1024),
    }), res as never)
    expect(res.status).toBe(413)
    expect((res.json() as ErrorResponse).error).toContain('too large')
  })

  it('delegates to the host fence and passes its verdict through verbatim (issue #17)', async () => {
    // 反代形态：socket 是网关地址、Host 是公开域名。宿主栅栏认它，本插件不许再挡一道。
    const seen: string[] = []
    deps.fence = (request) => {
      seen.push(String(request.headers.host))
      return undefined
    }
    const ok = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog)
      .handler(fakeReq('GET', SKILL_HUB_API.catalog, undefined, '172.19.0.1', 'dsh.example.com'), ok as never)
    expect(seen).toEqual(['dsh.example.com'])
    expect(ok.status).toBe(200)

    // 宿主判定「栅栏过了但没有浏览器会话」时，401 同样原样透传。
    deps.fence = () => 401
    const unauth = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), unauth as never)
    expect(unauth.status).toBe(401)
    expect(unauth.json()).toEqual({ error: 'unauthorized: browser session required' })
  })

  it('hostTrustFence: literal fallback without Connection, delegation with it, fail closed when it throws', () => {
    const remote = fakeReq('GET', '/', undefined, '10.0.0.5')
    expect(hostTrustFence(() => undefined)(remote)).toBe(403)
    expect(hostTrustFence(() => undefined)(fakeReq('GET', '/'))).toBeUndefined()

    let calls = 0
    const delegated = hostTrustFence(() => ({
      requestRejection: () => { calls += 1; return 401 },
    } as never))
    expect(delegated(remote)).toBe(401)
    expect(calls).toBe(1)

    const broken = hostTrustFence(() => ({
      requestRejection: () => { throw new Error('fence unavailable') },
    } as never))
    expect(broken(remote)).toBe(403)
  })

  it('hostTrustFence: a service appearing later un-latches the fallback, and onMissing fires once (issue #17)', () => {
    const remote = fakeReq('GET', '/', undefined, '10.0.0.5')
    let connection: import('@deepseek-ai/dsh-client-connection').HostConnectionHandle | undefined
    let misses = 0
    const fence = hostTrustFence(
      () => connection,
      () => { misses += 1 },
    )

    // 启动早于 Connection：前几次请求走降级，且只报一次缺失。
    expect(fence(remote)).toBe(403)
    expect(fence(remote)).toBe(403)
    expect(misses).toBe(1)

    // Connection 上线后同一 fence 立即切换，不锁死在降级分支。
    connection = { requestRejection: () => undefined } as unknown as import('@deepseek-ai/dsh-client-connection').HostConnectionHandle
    expect(fence(remote)).toBeUndefined()
    expect(misses).toBe(1)

    // 服务再次消失（理论上不该发生）不重复报警，判定回到降级。
    connection = undefined
    expect(fence(remote)).toBe(403)
    expect(misses).toBe(1)
  })

  it('hostTrustFence: prefers requestRejection, degrades to isTrustedRequest, and steps aside on hosts that publish neither (issue #27)', () => {
    const remote = fakeReq('GET', '/', undefined, '10.0.0.5')
    const local = fakeReq('GET', '/')

    // dsh ≤ 0.2.2: the full /api fence (Host/Origin + browser session).
    let rejections = 0
    const legacy = hostTrustFence(() => ({
      requestRejection: () => { rejections += 1; return 401 },
      isTrustedRequest: () => true,
    } as never))
    expect(legacy(remote)).toBe(401)
    expect(rejections).toBe(1)

    // dsh 0.2.3: requestRejection removed; the Host/Origin half still exists
    // (as a private implementation member — asserted here by shape, not type).
    let upstream = 0
    const middle = hostTrustFence(
      () => ({ isTrustedRequest: (req: IncomingMessage) => req.socket.remoteAddress !== '10.0.0.5' } as never),
      undefined,
      () => { upstream += 1 },
    )
    expect(middle(remote)).toBe(403)
    expect(middle(local)).toBeUndefined()
    expect(upstream).toBe(0)

    // dsh 0.3: only admit(), which needs a credential provider; the webserver
    // authorizes named routes itself. Re-checking here could only 401 the panel,
    // so the fence steps aside — and says so exactly once.
    const modern = hostTrustFence(
      () => ({ admit: () => ({ rejection: 401 }) } as never),
      undefined,
      () => { upstream += 1 },
    )
    expect(modern(remote)).toBeUndefined()
    expect(modern(local)).toBeUndefined()
    expect(upstream).toBe(1)

    // Still fail closed when the host's own check throws.
    const broken = hostTrustFence(() => ({ isTrustedRequest: () => { throw new Error('fence unavailable') } } as never))
    expect(broken(local)).toBe(403)

    // A fence that reports the host's own authorization must never mask the
    // write marker: POST without the panel header is still refused.
    const passthrough = hostTrustFence(() => ({ admit: () => ({ peer: {} }) } as never))
    expect(passthrough(fakeReq('GET', '/'))).toBeUndefined()
  })

  it('reports stats unavailable without a reader, or when all usage displays are off', async () => {
    // 无 reader：面板显示空统计，不触发任何扫描。
    const empty = new FakeResponse()
    await routeFor(SKILL_HUB_API.stats).handler(fakeReq('GET', SKILL_HUB_API.stats), empty as never)
    expect(empty.json()).toEqual({ ok: true, available: false, stats: [] })

    // 有 reader 但三个展示开关全关：同样不调用 reader（kill-switch，issue #7）。
    let calls = 0
    deps.stats = async () => {
      calls += 1
      return [{ name: 'tdd', count: 1 }]
    }
    deps.config = () => ({ showUseCount: false, showUseTime: false, showGroupSummary: false }) as HubConfig
    const off = new FakeResponse()
    await routeFor(SKILL_HUB_API.stats).handler(fakeReq('GET', SKILL_HUB_API.stats), off as never)
    expect(off.json()).toEqual({ ok: true, available: false, stats: [] })
    expect(calls).toBe(0)

    // 默认开任意一个即正常服务。
    deps.config = () => ({ showUseCount: true }) as HubConfig
    const on = new FakeResponse()
    await routeFor(SKILL_HUB_API.stats).handler(fakeReq('GET', SKILL_HUB_API.stats), on as never)
    expect(on.json()).toEqual({ ok: true, available: true, stats: [{ name: 'tdd', count: 1 }] })
    expect(calls).toBe(1)

    // reader 自带的来源标记会透出（无标记时不加字段）。
    deps.stats.source = 'cold'
    const sourced = new FakeResponse()
    await routeFor(SKILL_HUB_API.stats).handler(fakeReq('GET', SKILL_HUB_API.stats), sourced as never)
    expect(sourced.json()).toEqual({ ok: true, available: true, source: 'cold', stats: [{ name: 'tdd', count: 1 }] })
  })

  it('serves the catalog with writable flags and diagnostics', async () => {
    const demoPath = join(home, 'skills', 'demo-skill', 'SKILL.md')
    skills.snapshot = async () => ({
      skills: [summary({ source: 'user-dsh', path: demoPath }), summary({ name: 'bundled-x', source: 'bundled', provider: 'bundled' })],
      complete: true,
    })
    // A broken file in the writable root shows up as a diagnostic.
    await writeFile(join(home, 'skills', 'broken.md'), '# no frontmatter', 'utf8')
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    expect(body.ok).toBe(true)
    expect(body.skills).toHaveLength(2)
    expect(body.skills[0].writable).toBe(true)
    expect(body.skills[0].path).toBe(demoPath)
    expect(body.skills[1].writable).toBe(false)
    expect(body.diagnostics).toHaveLength(1)
    expect(body.diagnostics[0].reason).toBe('missing YAML frontmatter (--- block)')
    // provider 跳过的文件必须带「异常」级，面板才会打红色标记。
    expect(body.diagnostics[0].level).toBe('error')
    // 面板标题旁的插件版本徽标数据源：随 catalog 附带当前安装版本。
    expect(body.pluginVersion).toMatch(/^\d+\.\d+\.\d+$/)
    // 公告统计：一层渐进加载注入的 name+description 总量必须能看见。
    expect(body.announcement.skills).toBe(2)
    expect(body.announcement.chars).toBe('demo-skill'.length + 'demo'.length + 'bundled-x'.length + 'demo'.length)
    // 短描述不触发截断告警（总量超标本身不再是风险）。
    expect(body.announcement.truncated).toEqual([])
  })

  it('stamps catalog rows with a persisted first-seen time instead of file birthtime', async () => {
    // sidecar 里已有的首次出现时间优先于文件 birthtime：技能文件被复制/重装
    // 换了创建时间，排序依据也不变。
    await writeFile(statePath(home), JSON.stringify({
      version: STORE_VERSION,
      disabled: [],
      firstSeen: { 'demo-skill': 12345 },
    }), 'utf8')
    skills.snapshot = async () => ({
      skills: [summary({ source: 'user-dsh' }), summary({ name: 'new-skill', source: 'user-dsh' })],
      complete: true,
    })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    const byName = new Map(body.skills.map((skill) => [skill.name, skill]))
    expect(byName.get('demo-skill')?.firstSeenAt).toBe(12345)
    // 第一次见到的技能：登记本次推断值并落盘。
    const fresh = byName.get('new-skill')?.firstSeenAt
    expect(fresh).toBeGreaterThan(0)
    const persisted = await new SkillHubStore(statePath(home)).listFirstSeen()
    expect(persisted).toEqual({ 'demo-skill': 12345, 'new-skill': fresh })

    // 第二次读取不会改写已登记的时间。
    const again = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), again as never)
    const second = again.json() as CatalogResponse
    expect(second.skills.find((skill) => skill.name === 'new-skill')?.firstSeenAt).toBe(fresh)
  })

  it('still serves the catalog when first-seen persistence is blocked by a corrupt sidecar', async () => {
    await writeFile(statePath(home), 'not json at all', 'utf8')
    skills.snapshot = async () => ({ skills: [summary()], complete: true })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    expect((res.json() as CatalogResponse).skills[0]?.firstSeenAt).toBeGreaterThan(0)
  })

  it('stores personal notes in the sidecar only and returns them with catalog and detail', async () => {
    const skillFile = join(home, 'skills', 'demo-skill', 'SKILL.md')
    await mkdir(dirname(skillFile), { recursive: true })
    const original = manifest('demo-skill')
    await writeFile(skillFile, original, 'utf8')
    skills.snapshot = async () => ({ skills: [summary({ source: 'user-dsh' })], complete: true })
    skills.get = async () => definition({ name: 'demo-skill', source: 'user-dsh', path: skillFile })

    const save = new FakeResponse()
    await routeFor(SKILL_HUB_API.note).handler(fakeReq('POST', SKILL_HUB_API.note, { name: 'demo-skill', note: '  这个用于视频剪辑\n先别删  ' }), save as never)
    expect(save.status).toBe(200)
    expect(save.json()).toEqual({ ok: true, name: 'demo-skill', note: '这个用于视频剪辑\n先别删' })
    // 备注只写 sidecar：SKILL.md 一个字节都不动。
    expect(await readFile(skillFile, 'utf8')).toBe(original)

    const cat = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), cat as never)
    expect((cat.json() as CatalogResponse).skills[0]?.note).toBe('这个用于视频剪辑\n先别删')
    const det = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=demo-skill'), det as never)
    expect((det.json() as { skill: SkillDetail }).skill.note).toBe('这个用于视频剪辑\n先别删')
    expect(await new SkillHubStore(statePath(home)).getNote('demo-skill')).toBe('这个用于视频剪辑\n先别删')

    // 空串/纯空白清空备注，目录与详情随之不再携带该字段。
    const clear = new FakeResponse()
    await routeFor(SKILL_HUB_API.note).handler(fakeReq('POST', SKILL_HUB_API.note, { name: 'demo-skill', note: '   ' }), clear as never)
    expect(clear.json()).toEqual({ ok: true, name: 'demo-skill', note: '' })
    expect(await new SkillHubStore(statePath(home)).getNote('demo-skill')).toBeUndefined()
    const cleared = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), cleared as never)
    expect((cleared.json() as CatalogResponse).skills[0]?.note).toBeUndefined()
  })

  it('rejects a note request without a name or with a non-string note', async () => {
    const missing = new FakeResponse()
    await routeFor(SKILL_HUB_API.note).handler(fakeReq('POST', SKILL_HUB_API.note, { note: 'x' }), missing as never)
    expect(missing.status).toBe(400)
    const badType = new FakeResponse()
    await routeFor(SKILL_HUB_API.note).handler(fakeReq('POST', SKILL_HUB_API.note, { name: 'demo-skill', note: 42 }), badType as never)
    expect(badType.status).toBe(400)
  })

  it('forwards the cwd query to the registry snapshot', async () => {
    let captured: string | undefined
    skills.snapshot = async (options?: { cwd?: string }) => {
      captured = options?.cwd
      return { skills: [], complete: true }
    }
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog + '?cwd=%2Ftmp%2Fproject'), res as never)
    expect(res.status).toBe(200)
    expect(captured).toBe('/tmp/project')
  })

  it('merges every known workspace into the default catalog with workspace fields', async () => {
    // workspace.json 声明两个工作区；每个工作区的 snapshot 返回其项目技能 + 用户级技能。
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: {
        workspaces: {
          a: { title: 'Alpha', path: '/ws/a' },
          b: { title: 'Beta', path: '/ws/b' },
        },
      },
    }), 'utf8')
    skills.snapshot = async (options?: { cwd?: string }) => {
      const user = summary({ name: 'shared-user' })
      if (options?.cwd === '/ws/a') {
        return { skills: [user, summary({ name: 'ws-a-skill', source: 'project-dsh', provider: 'skill-hub' })], complete: true }
      }
      if (options?.cwd === '/ws/b') {
        return { skills: [user, summary({ name: 'ws-b-skill', source: 'project-agents', provider: 'skill-hub' })], complete: false }
      }
      return { skills: [user], complete: true }
    }
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    expect(body.complete).toBe(false) // 任一工作区不完整则整体不完整
    const byName = new Map(body.skills.map((skill) => [skill.name, skill]))
    expect(byName.has('ws-a-skill')).toBe(true)
    expect(byName.get('ws-a-skill')).toMatchObject({ workspace: '/ws/a', workspaceTitle: 'Alpha', writable: false })
    expect(byName.get('ws-b-skill')).toMatchObject({ workspace: '/ws/b', workspaceTitle: 'Beta' })
    // 同名用户级技能只出现一次，且不带 workspace 字段。
    expect(byName.get('shared-user')).toMatchObject({ writable: true })
    expect(byName.get('shared-user')?.workspace).toBeUndefined()
  })

  it('reads interface metadata per workspace for same-named project skills', async () => {
    // 两个工作区各有同名项目技能 dup：interface 必须按（名字+工作区）各取各的，
    // 否则两行会串显示最后读到的那份 agents/openai.yaml。
    const wsA = join(dir, 'ws-a')
    const wsB = join(dir, 'ws-b')
    for (const [ws, label] of [[wsA, 'A'], [wsB, 'B']] as const) {
      const skillDir = join(ws, '.dsh', 'skills', 'dup')
      await mkdir(join(skillDir, 'agents'), { recursive: true })
      await writeFile(join(skillDir, 'agents', 'openai.yaml'), 'interface:\n  display_name: ' + label + '\n', 'utf8')
    }
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { a: { title: 'Alpha', path: wsA }, b: { title: 'Beta', path: wsB } } },
    }), 'utf8')
    skills.snapshot = async (options?: { cwd?: string }) => ({
      skills: options?.cwd === wsA || options?.cwd === wsB
        ? [summary({ name: 'dup', source: 'project-dsh', provider: 'skill-hub' })]
        : [],
      complete: true,
    })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    const rows = body.skills.filter((skill) => skill.name === 'dup')
    expect(rows.map((row) => [row.workspace, row.displayName])).toEqual([[wsA, 'A'], [wsB, 'B']])
  })

  it('flags duplicate names only across distinct source/provider identities', async () => {
    // 两个工作区快照返回同一个用户级技能：同一来源+提供者，不算重名。
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { a: { title: 'Alpha', path: '/ws/a' }, b: { title: 'Beta', path: '/ws/b' } } },
    }), 'utf8')
    skills.snapshot = async () => ({
      skills: [
        summary({ name: 'shared-user', source: 'user-dsh', provider: 'skill-hub' }),
        summary({ name: 'two-homes', source: 'custom', provider: 'openviking' }),
        summary({ name: 'two-homes', source: 'user-dsh', provider: 'skill-hub' }),
      ],
      complete: true,
    })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    // shared-user 在两个快照出现但身份一致 → 不标；two-homes 来源不同 → 标。
    expect(body.duplicateNames ?? []).toEqual(['two-homes'])
  })

  it('flags same-named project skills from the two project roots as duplicates', async () => {
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { a: { title: 'Alpha', path: '/ws/a' } } },
    }), 'utf8')
    skills.snapshot = async (options?: { cwd?: string }) => ({
      skills: options?.cwd === '/ws/a'
        ? [
            summary({ name: 'dup-project', source: 'project-dsh', provider: 'skill-hub' }),
            summary({ name: 'dup-project', source: 'project-agents', provider: 'skill-hub' }),
          ]
        : [],
      complete: true,
    })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    expect(body.duplicateNames ?? []).toEqual(['dup-project'])
  })

  it('does not flag a disabled tombstone as a duplicate when an active copy exists', async () => {
    await store.addDisabled({ name: 'code-review', description: 'old', path: join(home, 'skills', 'code-review', 'SKILL.md.disabled'), root: 'user-dsh', disabledAt: 1 })
    skills.snapshot = async () => ({
      skills: [summary({ name: 'code-review', source: 'user-dsh', provider: 'dsh-skills-manager-external' })],
      complete: true,
    })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    expect(body.duplicateNames ?? []).toEqual([])
    expect(body.disabled.map((record) => record.name)).toEqual(['code-review'])
  })

  it('falls back across workspaces when fetching a project skill detail without cwd', async () => {
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { a: { title: 'Alpha', path: '/ws/a' } } },
    }), 'utf8')
    const calls: Array<string | undefined> = []
    skills.get = async (name: string, options?: { cwd?: string }) => {
      calls.push(options?.cwd)
      return name === 'ws-a-skill' && options?.cwd === '/ws/a' ? definition({ name, source: 'project-dsh' }) : undefined
    }
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=ws-a-skill'), res as never)
    expect(res.status).toBe(200)
    expect(calls).toEqual([undefined, '/ws/a']) // 先查用户级未命中，再进工作区
    const miss = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=nope'), miss as never)
    expect(miss.status).toBe(404)
    expect(calls).toEqual([undefined, '/ws/a', undefined, '/ws/a'])
  })

  it('prefers a user-level detail over a same-named project skill when cwd is omitted', async () => {
    const projectPath = '/ws/a/.dsh/skills/dup/SKILL.md'
    const userPath = join(home, 'skills', 'dup', 'SKILL.md')
    const calls: Array<string | undefined> = []
    skills.get = async (name: string, options?: { cwd?: string }) => {
      calls.push(options?.cwd)
      if (name !== 'dup') return undefined
      return options?.cwd === '/ws/a'
        ? definition({ name, source: 'project-dsh', path: projectPath })
        : definition({ name, source: 'user-dsh', path: userPath })
    }
    const userRes = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=dup'), userRes as never)
    expect(userRes.status).toBe(200)
    expect((userRes.json() as { skill: SkillDetail }).skill.path).toBe(userPath)
    expect(calls).toEqual([undefined])

    const projectRes = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=dup&cwd=%2Fws%2Fa'), projectRes as never)
    expect((projectRes.json() as { skill: SkillDetail }).skill.path).toBe(projectPath)
    expect(calls).toEqual([undefined, '/ws/a'])
  })

  it('serves skill detail and 404s unknown names', async () => {
    skills.get = async (name: string) => name === 'demo-skill' ? definition({ path: '/x/demo-skill/SKILL.md' }) : undefined
    const ok = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=demo-skill'), ok as never)
    expect(ok.status).toBe(200)
    const missing = new FakeResponse()
    await routeFor(SKILL_HUB_API.skill).handler(fakeReq('GET', SKILL_HUB_API.skill + '?name=nope'), missing as never)
    expect(missing.status).toBe(404)
  })

  it('toggles a writable skill off and back on', async () => {
    const path = join(home, 'skills', 'demo-skill', 'SKILL.md')
    await mkdir(join(home, 'skills', 'demo-skill'), { recursive: true })
    await writeFile(path, '---\nname: demo-skill\ndescription: demo\n---\n\nbody', 'utf8')
    skills.get = async () => definition({ path })
    const off = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'demo-skill', enabled: false }), off as never)
    expect(off.status).toBe(200)
    expect(await store.listDisabled()).toHaveLength(1)
    // 停用不再改名文件：SKILL.md 始终在位，模型可调用性由 override 压住。
    await expect(access(path)).resolves.toBeUndefined()
    expect(await store.listInvocationOverrides()).toContain(path)
    const on = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'demo-skill', enabled: true }), on as never)
    expect(on.status).toBe(200)
    expect(await store.listDisabled()).toHaveLength(0)
    expect(await store.listInvocationOverrides()).not.toContain(path)
    await expect(access(path)).resolves.toBeUndefined()
  })

  it('treats a repeated toggle to the same state as a no-op (double-click)', async () => {
    const dir = join(home, 'skills', 'double-click')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: double-click\ndescription: demo\n---\n\nbody', 'utf8')
    skills.get = async () => definition({ name: 'double-click', path: join(dir, 'SKILL.md') })
    const first = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'double-click', enabled: false }), first as never)
    expect(first.status).toBe(200)
    expect(await store.listDisabled()).toHaveLength(1)
    // 连点第二下：磁盘已经停用，必须回 200 而不是 4xx 让前端弹红色错误条。
    const second = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'double-click', enabled: false }), second as never)
    expect(second.status).toBe(200)
    expect((second.json() as { ok: boolean }).ok).toBe(true)
    expect(await store.listDisabled()).toHaveLength(1)
  })

  it('serializes concurrent toggle writes without a 4xx or a lost policy', async () => {
    const dir = join(home, 'skills', 'concurrent')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'SKILL.md')
    await writeFile(file, '---\nname: concurrent\ndescription: demo\n---\n\nbody', 'utf8')
    skills.get = async () => definition({ name: 'concurrent', path: file })
    // 六个同时到达的写：全局串行队列保证不会在 sidecar 上读改写交错。
    const responses = await Promise.all(Array.from({ length: 6 }, async () => {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'concurrent', enabled: false }), res as never)
      return res
    }))
    expect(responses.every((res) => res.status === 200)).toBe(true)
    expect(await store.listDisabled()).toHaveLength(1)
    expect(await store.listInvocationOverrides()).toEqual([file])
  })

  it('refuses to toggle read-only sources', async () => {
    skills.get = async () => definition({ source: 'bundled', provider: 'bundled' })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'demo-skill', enabled: false }), res as never)
    expect(res.status).toBe(409)
    const body = res.json() as ErrorResponse
    expect(body.error).toContain('managed outside the hub')
  })

  it('disables a whole group in one write', async () => {
    for (const name of ['batch-a', 'batch-b']) {
      const dir = join(home, 'skills', name)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: A batch skill\n---\n\nbody', 'utf8')
    }
    skills.get = async (name: string) => definition({ name, path: join(home, 'skills', name, 'SKILL.md'), source: 'user-dsh' })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggleBatch).handler(fakeReq('POST', SKILL_HUB_API.toggleBatch, { names: ['batch-a', 'batch-b'], enabled: false }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').ToggleBatchResponse
    expect(body.ok).toBe(true)
    expect(body.failures).toEqual([])
    expect(await store.listDisabled()).toHaveLength(2)
  })

  it('re-enables a group and skips already-enabled names as no-ops', async () => {
    const pathA = join(home, 'skills', 'batch-a', 'SKILL.md')
    const pathB = join(home, 'skills', 'batch-b', 'SKILL.md')
    for (const pth of [pathA, pathB]) {
      await mkdir(dirname(pth), { recursive: true })
      await writeFile(pth, '---\nname: x\ndescription: y\n---\n\nbody', 'utf8')
    }
    const { disableSkill } = await import('./skillfs.ts')
    const disabledA = await disableSkill(pathA)
    await store.addDisabled({ name: 'batch-a', description: 'y', path: disabledA, root: 'user-dsh', disabledAt: 1 })
    skills.get = async (name: string) => definition({ name, source: 'user-dsh' })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggleBatch).handler(fakeReq('POST', SKILL_HUB_API.toggleBatch, { names: ['batch-a', 'batch-b'], enabled: true }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').ToggleBatchResponse
    expect(body.failures).toEqual([])
    expect(await store.listDisabled()).toHaveLength(0)
  })

  it('reports per-name failures for read-only skills while landing the rest', async () => {
    const dir = join(home, 'skills', 'batch-c')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: batch-c\ndescription: ok\n---', 'utf8')
    skills.get = async (name: string) => name === 'batch-c'
      ? definition({ name, path: join(dir, 'SKILL.md'), source: 'user-dsh' })
      : definition({ name, source: 'bundled', provider: 'bundled' })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggleBatch).handler(fakeReq('POST', SKILL_HUB_API.toggleBatch, { names: ['batch-c', 'readonly-x'], enabled: false }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').ToggleBatchResponse
    expect(body.failures).toHaveLength(1)
    expect(body.failures[0].name).toBe('readonly-x')
    expect(await store.listDisabled()).toHaveLength(1)
  })

  // -------------------------------------------------------- skill delete
  it('deletes one writable skill into the restorable trash and cleans metadata', async () => {
    const dir = join(home, 'skills', 'delete-me')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: delete-me\ndescription: x\n---\n\nbody', 'utf8')
    const tag = await store.saveTag({ name: 'web' })
    await store.setTagMembers(tag.id, ['delete-me'])
    await store.addSourceSkill('repo/a', 'skills', 'sha', undefined, 'delete-me')
    skills.get = async () => definition({ name: 'delete-me', path: join(dir, 'SKILL.md'), source: 'user-dsh' })
    const invalidate = vi.fn()
    deps.invalidate = invalidate

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'delete-me' }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SkillDeleteResponse
    expect(body.path.startsWith(join(home, 'skills', '.trash', 'delete-me-'))).toBe(true)
    await expect(access(dir)).rejects.toThrow()
    expect((await store.listTags())[0].skillNames).toEqual([])
    expect(await store.listSources()).toEqual([])
    expect(await store.listOrigins()).toEqual({})
    expect(invalidate).toHaveBeenCalledTimes(1)

    const restore = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceRestore).handler(fakeReq('POST', SKILL_HUB_API.sourceRestore, { name: 'delete-me' }), restore as never)
    expect(restore.status).toBe(200)
    await expect(access(join(dir, 'SKILL.md'))).resolves.toBeUndefined()
    // 恢复后来源归属与角色成员一并恢复（不再变成「个人技能」）。
    expect((await store.getSource('repo/a'))?.skills).toEqual(['delete-me'])
    expect((await store.listTags()).find((tag) => tag.name === 'web')?.skillNames).toEqual(['delete-me'])
  })

  it('deletes and restores a flat skill file', async () => {
    const flat = join(home, 'skills', 'flat-delete.md')
    await writeFile(flat, '---\nname: flat-delete\ndescription: x\n---\n\nbody', 'utf8')
    skills.get = async () => definition({ name: 'flat-delete', path: flat, source: 'user-dsh' })

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'flat-delete' }), res as never)
    expect(res.status).toBe(200)
    await expect(access(flat)).rejects.toThrow()
    const trash = await store.listTrash()
    expect(trash[0].sourcePath).toBe(flat)

    const restore = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceRestore).handler(fakeReq('POST', SKILL_HUB_API.sourceRestore, { name: 'flat-delete' }), restore as never)
    expect(restore.status).toBe(200)
    await expect(access(flat)).resolves.toBeUndefined()
  })

  it('rejects deleting read-only, missing, and out-of-root skills', async () => {
    skills.get = async () => definition({ source: 'bundled', provider: 'bundled', path: '/bundled/x/SKILL.md' })
    const readOnly = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'x' }), readOnly as never)
    expect(readOnly.status).toBe(409)

    skills.get = async () => definition({ source: 'user-dsh', path: '/outside/skills/x/SKILL.md' })
    const outside = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'x' }), outside as never)
    expect(outside.status).toBe(409)

    skills.get = async () => undefined
    const missing = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'x' }), missing as never)
    expect(missing.status).toBe(404)

    const empty = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, {}), empty as never)
    expect(empty.status).toBe(400)
  })

  it('refuses to trash a hub-disabled record whose sidecar path is outside the writable roots', async () => {
    // 防御损坏的 sidecar：禁用态删除走 disabled.path，必须先做包含性校验，
    // 否则一条伪造路径就能把任意目录挪进 .trash。
    skills.get = async () => undefined
    await store.addDisabled({ name: 'evil', description: '', path: '/etc/passwd', root: 'user-dsh', disabledAt: Date.now() })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'evil' }), res as never)
    expect(res.status).toBe(409)
    expect(res.json()).toEqual({ error: 'disabled skill path is outside the hub writable roots' })
    expect(await store.listTrash()).toEqual([])
  })

  it('creates a skill scaffold and rejects bad names', async () => {
    const ok = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'new-skill', description: 'Fresh' }), ok as never)
    expect(ok.status).toBe(201)
    const bad = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'Not Valid' }), bad as never)
    expect(bad.status).toBe(400)
  })

  it('passes the Markdown body through when creating a skill', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'body-route', description: 'Fresh', body: '## Usage\n\nRun it.' }), res as never)
    expect(res.status).toBe(201)
    const created = res.json() as { path: string }
    expect(await readFile(created.path, 'utf8')).toContain('## Usage\n\nRun it.')
  })

  it('creates a skill inside a registered workspace', async () => {
    const project = join(dir, 'ws-proj')
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: project, title: 'ws-proj' } } },
    }))
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, {
      name: 'workspace-created', description: 'From workspace', body: '# Workspace\n\nHello', workspace: project,
    }), res as never)
    expect(res.status).toBe(201)
    const created = res.json() as { path: string; workspace?: string }
    expect(created.workspace).toBe(project)
    expect(created.path).toBe(join(project, '.dsh', 'skills', 'workspace-created', 'SKILL.md'))
    expect(await readFile(created.path, 'utf8')).toContain('# Workspace\n\nHello')
  })

  it('refuses a workspace create when .agents/skills already occupies the name', async () => {
    const project = join(dir, 'ws-agents-occupied')
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, '.agents', 'skills', 'occupied'), { recursive: true })
    await writeFile(join(project, '.agents', 'skills', 'occupied', 'SKILL.md'), '---\nname: occupied\ndescription: already there\n---\n')
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: project, title: 'ws-agents-occupied' } } },
    }))
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, {
      name: 'occupied', description: 'x', workspace: project,
    }), res as never)
    expect(res.status).toBe(409)
  })

  it('rejects a create request for an unregistered workspace', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, {
      name: 'nope', description: 'x', workspace: '/not/a/known/workspace',
    }), res as never)
    expect(res.status).toBe(400)
    expect((res.json() as ErrorResponse).error).toContain('workspace')
  })

  it('refuses to create a duplicate name', async () => {
    skills.get = async () => definition({})
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'demo-skill' }), res as never)
    expect(res.status).toBe(409)
  })

  it('refuses to create a skill whose name is currently disabled', async () => {
    await store.addDisabled({
      name: 'demo-skill',
      description: 'old disabled skill',
      path: join(home, 'skills', 'demo-skill', 'SKILL.md.disabled'),
      root: 'user-dsh',
      disabledAt: Date.now(),
    })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'demo-skill' }), res as never)
    expect(res.status).toBe(409)
  })

  it('serves the hub config with saved overrides', async () => {
    const routes = makeRoutes({
      ...deps,
      config: () => ({ enabled: false, announceToAgent: true }),
      saved: () => ({ enabled: false }),
    })
    const res = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('GET', SKILL_HUB_API.config), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as ConfigResponse
    expect(body.ok).toBe(true)
    expect(body.pluginVersion).toMatch(/^\d+\.\d+\.\d+$/)
    expect(body.config).toEqual({ enabled: false, announceToAgent: true, showUseCount: true, showUseTime: true, showGroupSummary: true, statsWindowDays: 14, statsScanMinutes: 5 })
    expect(body.saved).toEqual({ enabled: false })
  })

  it('never echoes the github token back from the config route', async () => {
    const token = 'ghp_secretsecret123abc'
    // GET with a token in effect: the flag says yes, no payload field carries it.
    const getRoutes = makeRoutes({
      ...deps,
      config: () => ({ enabled: true, announceToAgent: true, githubToken: token }),
      saved: () => ({ githubToken: token }),
    })
    const get = new FakeResponse()
    await getRoutes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('GET', SKILL_HUB_API.config), get as never)
    expect(get.status).toBe(200)
    const body = get.json() as ConfigResponse
    expect(body.githubTokenSet).toBe(true)
    expect(body.config).not.toHaveProperty('githubToken')
    expect(body.saved).not.toHaveProperty('githubToken')
    expect(get.body).not.toContain(token)

    // POST, local merge path (no owner updateConfig).
    const merged = new FakeResponse()
    await getRoutes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { enabled: true }), merged as never)
    expect(merged.status).toBe(200)
    expect((merged.json() as ConfigResponse).config).not.toHaveProperty('githubToken')
    expect(merged.body).not.toContain(token)

    // POST, owner updateConfig path.
    const updateConfig = async (): Promise<HubConfig> => ({ enabled: true, announceToAgent: true, showUseCount: true, showUseTime: true, showGroupSummary: true, githubToken: token })
    const postRoutes = makeRoutes({ ...deps, updateConfig })
    const posted = new FakeResponse()
    await postRoutes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { enabled: true }), posted as never)
    expect(posted.status).toBe(200)
    const postBody = posted.json() as ConfigResponse
    expect(postBody.githubTokenSet).toBe(true)
    expect(postBody.config).not.toHaveProperty('githubToken')
    expect(posted.body).not.toContain(token)
  })

  it('reports githubTokenSet false when no token is configured', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.config).handler(fakeReq('GET', SKILL_HUB_API.config), res as never)
    const body = res.json() as ConfigResponse
    expect(body.githubTokenSet).toBe(false)
  })

  it('patches the hub config through the owner updateConfig', async () => {
    const patches: Array<Partial<HubConfig>> = []
    const updateConfig = async (patch: Partial<HubConfig>): Promise<HubConfig> => {
      patches.push(patch)
      return { enabled: false, announceToAgent: false, showUseCount: true, showUseTime: true, showGroupSummary: true }
    }
    const routes = makeRoutes({
      ...deps,
      config: () => ({ enabled: true, announceToAgent: true }),
      saved: () => ({ enabled: false, announceToAgent: false }),
      updateConfig,
    })
    const res = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { announceToAgent: false }), res as never)
    expect(res.status).toBe(200)
    expect(patches).toEqual([{ announceToAgent: false }])
    const body = res.json() as ConfigResponse
    expect(body.config).toEqual({ enabled: false, announceToAgent: false, showUseCount: true, showUseTime: true, showGroupSummary: true })
  })

  it('clears a saved override with null on the config route', async () => {
    const patches: Array<Partial<HubConfig>> = []
    const updateConfig = async (patch: Partial<HubConfig>): Promise<HubConfig> => {
      patches.push(patch)
      return { enabled: true, announceToAgent: true, showUseCount: true, showUseTime: true, showGroupSummary: true }
    }
    const routes = makeRoutes({
      ...deps,
      config: () => ({ enabled: false, announceToAgent: true }),
      saved: () => ({ enabled: false }),
      updateConfig,
    })
    const res = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { enabled: null }), res as never)
    expect(res.status).toBe(200)
    expect(patches).toEqual([{ enabled: undefined }])
  })

  it('rejects non-boolean config patches', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.config).handler(fakeReq('POST', SKILL_HUB_API.config, { enabled: 'yes' }), res as never)
    expect(res.status).toBe(400)
    const body = res.json() as ErrorResponse
    expect(body.error).toContain('enabled must be a boolean or null')
  })

  it('sets and clears the github token through the config route', async () => {
    const patches: Array<Partial<HubConfig>> = []
    const updateConfig = async (patch: Partial<HubConfig>): Promise<HubConfig> => {
      patches.push(patch)
      return { enabled: true, announceToAgent: true, showUseCount: true, showUseTime: true, showGroupSummary: true, statsWindowDays: 14, statsScanMinutes: 5 }
    }
    const routes = makeRoutes({ ...deps, updateConfig })
    const set = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { githubToken: 'ghp_1234567890abcdef' }), set as never)
    expect(set.status).toBe(200)
    expect(patches).toEqual([{ githubToken: 'ghp_1234567890abcdef' }])
    const clear = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { githubToken: null }), clear as never)
    expect(clear.status).toBe(200)
    expect(patches[1]).toEqual({ githubToken: undefined })
    const bad = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('POST', SKILL_HUB_API.config, { githubToken: 'not a token!' }), bad as never)
    expect(bad.status).toBe(400)
  })

  it('keeps the config route up while the hub is disabled (business routes 503)', async () => {
    const routes = makeRoutes({
      ...deps,
      config: () => ({ enabled: false, announceToAgent: true }),
      saved: () => ({ enabled: false }),
    })
    const business = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.catalog)?.handler(fakeReq('GET', SKILL_HUB_API.catalog), business as never)
    expect(business.status).toBe(503)
    const cfg = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('GET', SKILL_HUB_API.config), cfg as never)
    expect(cfg.status).toBe(200)
  })

  // ------------------------------------------------------- market sources
  it('lists, adds, and removes market sources', async () => {
    const list = new FakeResponse()
    await routeFor(SKILL_HUB_API.market).handler(fakeReq('GET', SKILL_HUB_API.market), list as never)
    expect((list.json() as import('./protocol.ts').MarketSourcesResponse).repos).toEqual([])
    const add = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSource).handler(fakeReq('POST', SKILL_HUB_API.marketSource, { repo: 'https://github.com/anthropics/skills' }), add as never)
    expect(add.status).toBe(200)
    expect((add.json() as import('./protocol.ts').MarketSourceResponse).repos).toEqual([{ repo: 'anthropics/skills' }])
    const dup = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSource).handler(fakeReq('POST', SKILL_HUB_API.marketSource, { repo: 'anthropics/skills' }), dup as never)
    expect((dup.json() as import('./protocol.ts').MarketSourceResponse).repos).toEqual([{ repo: 'anthropics/skills' }])
    const pinned = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSource).handler(fakeReq('POST', SKILL_HUB_API.marketSource, { repo: 'other/repo@v2.0.0' }), pinned as never)
    expect(pinned.status).toBe(200)
    expect((pinned.json() as import('./protocol.ts').MarketSourceResponse).repos).toEqual([
      { repo: 'anthropics/skills' },
      { repo: 'other/repo', ref: 'v2.0.0' },
    ])
    const bad = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSource).handler(fakeReq('POST', SKILL_HUB_API.marketSource, { repo: 'not a repo' }), bad as never)
    expect(bad.status).toBe(400)
    const del = new FakeResponse()
    await routeFor(SKILL_HUB_API.marketSourceDelete).handler(fakeReq('POST', SKILL_HUB_API.marketSourceDelete, { repo: 'anthropics/skills' }), del as never)
    expect((del.json() as import('./protocol.ts').MarketSourceResponse).repos).toEqual([{ repo: 'other/repo', ref: 'v2.0.0' }])
  })

  // 回归：重复添加一个已存在的源只改它的 ref、不重排列表，所以响应必须回传
  // 服务端归一化的 slug —— 客户端不能靠 `repos[repos.length - 1]` 猜操作对象。
  it('returns the resolved slug of the added market source, not a list position', async () => {
    const add = async (repo: string): Promise<import('./protocol.ts').MarketSourceAddResponse> => {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSource).handler(fakeReq('POST', SKILL_HUB_API.marketSource, { repo }), res as never)
      expect(res.status).toBe(200)
      return res.json() as import('./protocol.ts').MarketSourceAddResponse
    }
    await add('first/repo')
    await add('second/repo')
    const again = await add('first/repo@v9.9.9')
    expect(again.repo).toBe('first/repo')
    // 本次操作对象并不在末位：按位置猜会拿到 second/repo。
    expect(again.repos[again.repos.length - 1].repo).toBe('second/repo')
    expect(again.repos).toEqual([{ repo: 'first/repo', ref: 'v9.9.9' }, { repo: 'second/repo' }])
    // URL 输入也归一到同一个 slug。
    expect((await add('https://github.com/third/repo')).repo).toBe('third/repo')
  })

  // 回归：未定版的市场源也必须吃 5 分钟节流。曾经把节流时间戳写在「未定版
  // 早退」之后，于是未定版的源每次检查都重新打 GitHub /releases/latest。
  it('throttles the market check for an unpinned source as well', async () => {
    lastMarketCheck.clear()
    await store.addMarketSource('unpinned/throttle-target')
    let releaseLookups = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/releases/latest')) {
        releaseLookups += 1
        return jsonResponse({ tag_name: 'v3.1.4' })
      }
      return new Response('unexpected url: ' + url, { status: 599 })
    }))
    try {
      const first = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), first as never)
      const firstBody = first.json() as import('./protocol.ts').MarketCheckResponse
      expect(firstBody.results[0]).toMatchObject({ repo: 'unpinned/throttle-target', latestTag: 'v3.1.4' })
      expect(firstBody.results[0].throttled).toBeUndefined()

      const second = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), second as never)
      const secondBody = second.json() as import('./protocol.ts').MarketCheckResponse
      expect(secondBody.results[0].throttled).toBe(true)
      // 第二次没有发生任何上游查询。
      expect(releaseLookups).toBe(1)
    } finally {
      vi.unstubAllGlobals()
      lastMarketCheck.clear()
    }
  })

  // 分支钉版不能被 `latestTag !== ref` 误报成新版本：分支跟踪的是提交，
  // 不是发布 tag；点「更新」更不该把 main 悄悄换成发布 tag。
  it('does not report a branch pin as a new release', async () => {
    lastMarketCheck.clear()
    await store.addMarketSource('branch/repo', 'main')
    await store.setMarketSourceCommit('branch/repo', 'sha-main')
    stubFetch([
      ['/releases/latest', jsonResponse({ tag_name: 'v1.2.3' })],
      ['/commits/main', jsonResponse({ sha: 'sha-main', commit: { tree: { sha: 'tree-main' } } })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), res as never)
      const body = res.json() as import('./protocol.ts').MarketCheckResponse
      expect(body.results[0]).toMatchObject({ repo: 'branch/repo', ref: 'main', updateAvailable: false, commitSha: 'sha-main' })
      expect(body.results[0].latestTag).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
      lastMarketCheck.clear()
    }
  })

  it('reports a newer stable release when the pin is an older release tag', async () => {
    lastMarketCheck.clear()
    await store.addMarketSource('release/repo', 'v1.0.0')
    await store.setMarketSourceCommit('release/repo', 'sha-v1')
    stubFetch([
      ['/releases/latest', jsonResponse({ tag_name: 'v1.2.3' })],
      ['/commits/v1.0.0', jsonResponse({ sha: 'sha-v1', commit: { tree: { sha: 'tree-v1' } } })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), res as never)
      const body = res.json() as import('./protocol.ts').MarketCheckResponse
      expect(body.results[0]).toMatchObject({ repo: 'release/repo', ref: 'v1.0.0', updateAvailable: true, latestTag: 'v1.2.3' })
    } finally {
      vi.unstubAllGlobals()
      lastMarketCheck.clear()
    }
  })

  it('backfills a missing commit baseline on the first branch check', async () => {
    lastMarketCheck.clear()
    await store.addMarketSource('branch/new', 'main')
    stubFetch([
      ['/releases/latest', new Response('no releases', { status: 404 })],
      ['/commits/main', jsonResponse({ sha: 'sha-first', commit: { tree: { sha: 'tree-first' } } })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), res as never)
      const body = res.json() as import('./protocol.ts').MarketCheckResponse
      expect(body.results[0]).toMatchObject({ repo: 'branch/new', ref: 'main', updateAvailable: false, commitSha: 'sha-first' })
      expect((await store.getMarketSource('branch/new'))?.commitSha).toBe('sha-first')
    } finally {
      vi.unstubAllGlobals()
      lastMarketCheck.clear()
    }
  })

  it('does not book the throttle when the commit lookup fails', async () => {
    lastMarketCheck.clear()
    await store.addMarketSource('retry/repo', 'main')
    await store.setMarketSourceCommit('retry/repo', 'sha-main')
    let commitCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/releases/latest')) return jsonResponse({ tag_name: 'v1.0.0' })
      if (url.includes('/commits/main')) {
        commitCalls += 1
        if (commitCalls === 1) return new Response('boom', { status: 500 })
        return jsonResponse({ sha: 'sha-main', commit: { tree: { sha: 'tree-main' } } })
      }
      return new Response('unexpected url: ' + url, { status: 599 })
    }))
    try {
      const first = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), first as never)
      expect((first.json() as import('./protocol.ts').MarketCheckResponse).results[0]?.error).toBeDefined()

      const second = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketCheck).handler(fakeReq('GET', SKILL_HUB_API.marketCheck), second as never)
      const secondBody = second.json() as import('./protocol.ts').MarketCheckResponse
      // 失败那次不记账：立即重查必须真的重新请求，而不是 throttled。
      expect(secondBody.results[0]?.throttled).toBeUndefined()
      expect(secondBody.results[0]?.error).toBeUndefined()
      expect(commitCalls).toBe(2)
    } finally {
      vi.unstubAllGlobals()
      lastMarketCheck.clear()
    }
  })

  it('propagates a manual market pin to the tracked source record', async () => {
    lastMarketCheck.clear()
    lastSourceCheck.clear()
    await store.addMarketSource('pin/repo', 'v2.0.0')
    await store.addSourceSkill('pin/repo', 'skills', 'sha-v2', 'v2.0.0', 'alpha')
    // 模拟旧检查留下的节流记录：钉版后必须允许立即重查。
    lastMarketCheck.set('pin/repo', Date.now())
    lastSourceCheck.set('pin/repo', Date.now())
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSourceRef)
        .handler(fakeReq('POST', SKILL_HUB_API.marketSourceRef, { repo: 'pin/repo', ref: 'v1.0.0' }), res as never)
      expect(res.status).toBe(200)
      expect((await store.getSource('pin/repo'))?.ref).toBe('v1.0.0')
      expect(lastMarketCheck.has('pin/repo')).toBe(false)
      expect(lastSourceCheck.has('pin/repo')).toBe(false)
    } finally {
      lastMarketCheck.clear()
      lastSourceCheck.clear()
    }
  })

  it('re-pins the market source when the sync carries a newer ref', async () => {
    await store.addMarketSource('mattpocock/skills', 'v1.2.3')
    await store.setMarketSourceCommit('mattpocock/skills', 'sha-old')
    lastMarketCheck.set('mattpocock/skills', Date.now())
    lastSourceCheck.set('mattpocock/skills', Date.now())
    const commit = jsonResponse({ sha: 'sha-132', commit: { tree: { sha: 'tree-132' } } })
    stubFetch([['/commits/v1.3.2', commit]])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSync)
        .handler(fakeReq('POST', SKILL_HUB_API.marketSync, { repo: 'mattpocock/skills', ref: 'v1.3.2' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').MarketSyncResponse
      expect(body.ref).toBe('v1.3.2')
      expect(body.commitSha).toBe('sha-132')
      // 存储侧 ref 和 commit 必须一次性同时更新：只改响应不改记录，
      // 下次检查仍认为停在旧版本。
      expect((await store.listMarketSources())[0]).toMatchObject({ ref: 'v1.3.2', commitSha: 'sha-132' })
      // 成功的同步要清掉两边的旧节流，下一次检查才能立即反映新状态。
      expect(lastMarketCheck.has('mattpocock/skills')).toBe(false)
      expect(lastSourceCheck.has('mattpocock/skills')).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      lastMarketCheck.clear()
      lastSourceCheck.clear()
    }
  })

  it('leaves the pin and baseline untouched when the requested ref cannot be resolved', async () => {
    await store.addMarketSource('mattpocock/skills', 'v1.2.3')
    await store.setMarketSourceCommit('mattpocock/skills', 'sha-old')
    stubFetch([['/commits/v9.9.9', new Response('not found', { status: 404 })]])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSync)
        .handler(fakeReq('POST', SKILL_HUB_API.marketSync, { repo: 'mattpocock/skills', ref: 'v9.9.9' }), res as never)
      expect(res.status).toBe(404)
      // 失败的同步不得把市场源钉在坏 ref 上，也不得清掉旧 commit 基线。
      expect(await store.getMarketSource('mattpocock/skills')).toEqual({ repo: 'mattpocock/skills', ref: 'v1.2.3', commitSha: 'sha-old' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('returns only the skills that differ under the newly resolved ref', async () => {
    await store.addMarketSource('mattpocock/skills', 'v1.2.3')
    await store.addSourceSkill('mattpocock/skills', 'skills', 'old-sha', 'v1.2.3', 'alpha')
    await store.addSourceSkill('mattpocock/skills', 'skills', 'old-sha', 'v1.2.3', 'beta')
    await store.mergeSourceManifest('mattpocock/skills', { 'skills/alpha/SKILL.md': 10 }, 'skills/alpha')
    await store.mergeSourceManifest('mattpocock/skills', { 'skills/beta/SKILL.md': 10 }, 'skills/beta')
    stubFetch([
      ['/commits/v1.3.2', jsonResponse({ sha: 'sha-132', commit: { tree: { sha: 'tree-132' } } })],
      ['/git/trees/tree-132', jsonResponse({ tree: [{ path: 'skills/alpha/SKILL.md', type: 'blob', size: 99 }] })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSync)
        .handler(fakeReq('POST', SKILL_HUB_API.marketSync, { repo: 'mattpocock/skills', ref: 'v1.3.2' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').MarketSyncResponse
      expect(body.updated).toEqual(['alpha'])
      expect(body.deleted).toEqual(['beta'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a successful pin when the post-sync tree lookup fails', async () => {
    await store.addMarketSource('mattpocock/skills', 'v1.2.3')
    await store.addSourceSkill('mattpocock/skills', 'skills', 'old-sha', 'v1.2.3', 'alpha')
    stubFetch([['/commits/v1.3.2', jsonResponse({ sha: 'sha-132', commit: { tree: { sha: 'tree-132' } } })]])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSync)
        .handler(fakeReq('POST', SKILL_HUB_API.marketSync, { repo: 'mattpocock/skills', ref: 'v1.3.2' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').MarketSyncResponse
      expect(body.updated).toBeUndefined()
      expect(body.deleted).toBeUndefined()
      // tree 拉取失败只影响可选的差异字段，pin 本身仍要落盘。
      expect(await store.getMarketSource('mattpocock/skills')).toMatchObject({ ref: 'v1.3.2', commitSha: 'sha-132' })
    } finally {
      vi.unstubAllGlobals()
    }
  })


  it('keeps the pinned ref when the sync carries none', async () => {
    await store.addMarketSource('mattpocock/skills', 'v1.2.3')
    stubFetch([['/commits/v1.2.3', jsonResponse({ sha: 'sha-123', commit: { tree: { sha: 'tree-123' } } })]])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.marketSync)
        .handler(fakeReq('POST', SKILL_HUB_API.marketSync, { repo: 'mattpocock/skills' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').MarketSyncResponse
      expect(body.ref).toBe('v1.2.3')
      expect((await store.listMarketSources())[0]?.ref).toBe('v1.2.3')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // resolveHubConfig 收敛为单参数后，越界值仍必须回落到 schema 默认，
  // 而不是被写进有效配置。
  it('clamps the numeric stats knobs and fills the remaining defaults', async () => {
    const routes = makeRoutes({
      ...deps,
      config: () => ({ enabled: true, announceToAgent: true, statsWindowDays: -5, statsScanMinutes: 0 }),
    })
    const res = new FakeResponse()
    await routes.find((r) => r.path === SKILL_HUB_API.config)?.handler(fakeReq('GET', SKILL_HUB_API.config), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as ConfigResponse
    expect(body.config.statsWindowDays).toBe(14)
    expect(body.config.statsScanMinutes).toBe(5)
  })

  // ------------------------------------------------------- repo import (B方案 job+轮询)
  it('imports repo skills and records the upstream source', async () => {
    const skillMd = '---\nname: code-review\ndescription: Reviews code\n---\n\nbody'
    stubFetch([
      // 更具体的 URL 在前（stubFetch 按顺序匹配）。
      ['repos/example/repo/git/trees/tree1', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
        { path: 'skills/code-review/helper.py', type: 'blob', size: 20 },
      ] })],
      ['repos/example/repo/commits', jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })],
      ['repos/example/repo', jsonResponse({ default_branch: 'main' })],
      ['raw.githubusercontent.com/example/repo/abc123/skills/code-review/SKILL.md', new Response(skillMd, { status: 200 })],
      ['raw.githubusercontent.com/example/repo/abc123/skills/code-review/helper.py', new Response('x = 1', { status: 200 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, { repo: 'example/repo', paths: ['skills/code-review/SKILL.md'] }), res as never)
      expect(res.status).toBe(200)
      const created = res.json() as import('./protocol.ts').RepoImportResponse
      expect(created.jobId).toMatch(/^imp_/)
      expect(created.total).toBe(1)
      // 轮询直到完成（后台任务选项2：关面板也继续跑，轮询查进度）
      const prog = await waitForImportJob(created.jobId)
      expect(prog.status).toBe('done')
      expect(prog!.imported).toHaveLength(1)
      expect(prog!.imported[0]).toMatchObject({ name: 'code-review', origin: 'example/repo' })
      await expect(access(join(home, 'skills', 'code-review', 'SKILL.md'))).resolves.toBeUndefined()
      const sources = await store.listSources()
      expect(sources).toHaveLength(1)
      expect(sources[0]).toMatchObject({ repo: 'example/repo', root: 'skills', commitSha: 'abc123', skills: ['code-review'] })
      expect(sources[0].manifest).toEqual({
        'skills/code-review/SKILL.md': 60,
        'skills/code-review/helper.py': 20,
      })
      // 导入的技能自动归入默认角色「通用」，角色 tab 里可见。
      expect((await store.getDefaultTag())?.skillNames).toEqual(['code-review'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects a second repo import while one is still running', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('raw.githubusercontent.com')) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      }
      if (url.includes('git/trees')) {
        return jsonResponse({ tree: [{ path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 }] })
      }
      if (url.includes('/commits')) return jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })
      if (url.includes('repos/example/repo')) return jsonResponse({ default_branch: 'main' })
      return new Response('unexpected url: ' + url, { status: 599 })
    }))
    try {
      const body = { repo: 'example/repo', paths: ['skills/code-review/SKILL.md'] }
      const first = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, body), first as never)
      expect(first.status).toBe(200)
      const { jobId } = first.json() as import('./protocol.ts').RepoImportResponse

      const second = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, body), second as never)
      expect(second.status).toBe(409)
      expect((second.json() as ErrorResponse).error).toContain('another import is already running')

      const cancel = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImportCancel).handler(fakeReq('POST', SKILL_HUB_API.repoImportCancel, { jobId }), cancel as never)
      expect(cancel.status).toBe(200)
      // Cancelling settles the status immediately, while the aborted download
      // still removes its temp dir asynchronously; wait for the background task
      // to unwind before afterEach removes `dir` (a concurrent rm races and can
      // fail with ENOTEMPTY on Linux).
      await importJobs.get(jobId)?.finished
      await vi.waitFor(async () => {
        const progress = new FakeResponse()
        await routeFor(SKILL_HUB_API.repoImportProgress).handler(fakeReq('GET', `${SKILL_HUB_API.repoImportProgress}?jobId=${jobId}`), progress as never)
        expect((progress.json() as import('./protocol.ts').RepoImportProgressResponse).status).toBe('cancelled')
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // ------------------------------------ 导入去重 vs 已禁用占位（issue #16）
  /** 造一个「已禁用同名占位」：目录还在，SKILL.md 被改名成 SKILL.md.disabled。 */
  async function seedDisabledPlaceholder(name: string) {
    const dir = join(home, 'skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md.disabled'), `---\nname: ${name}\ndescription: stub\n---\n`, 'utf8')
    await store.addDisabled({
      name,
      description: 'stub',
      path: join(dir, 'SKILL.md.disabled'),
      root: 'user-dsh',
      disabledAt: Date.now(),
    })
    return dir
  }

  it('does not flag a hub-disabled placeholder as existing when discovering', async () => {
    await seedDisabledPlaceholder('code-review')
    stubFetch([
      ['repos/example/repo/releases/latest', jsonResponse({ tag_name: 'v1.0.0' })],
      ['repos/example/repo/git/trees/v1.0.0', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
      ] })],
      ['repos/example/repo', jsonResponse({ default_branch: 'main' })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repo).handler(fakeReq('GET', `${SKILL_HUB_API.repo}?repo=example/repo`), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').RepoDiscoverResponse
      expect(body.ref).toBe('v1.0.0')
      // 禁用只该影响启用态；被算成 existing 会让勾选框直接 disabled，用户无从下手。
      expect(body.entries).toHaveLength(1)
      expect(body.entries[0]).toMatchObject({ name: 'code-review', existing: false })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('imports over a hub-disabled placeholder instead of skipping it', async () => {
    const dir = await seedDisabledPlaceholder('code-review')
    const skillMd = '---\nname: code-review\ndescription: Reviews code\n---\n\nbody'
    stubFetch([
      ['repos/example/repo/git/trees/tree1', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
      ] })],
      ['repos/example/repo/commits', jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })],
      ['repos/example/repo', jsonResponse({ default_branch: 'main' })],
      ['raw.githubusercontent.com/example/repo/abc123/skills/code-review/SKILL.md', new Response(skillMd, { status: 200 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, { repo: 'example/repo', paths: ['skills/code-review/SKILL.md'] }), res as never)
      expect(res.status).toBe(200)
      const created = res.json() as import('./protocol.ts').RepoImportResponse
      const prog = await waitForImportJob(created.jobId)
      expect(prog.status).toBe('done')
      // 关键：不再被「已存在」跳掉，真技能落地。
      expect(prog.skipped).toEqual([])
      expect(prog.imported.map((r) => r.name)).toEqual(['code-review'])
      expect(prog.replaced).toEqual(['code-review'])
      await expect(readFile(join(dir, 'SKILL.md'), 'utf8')).resolves.toContain('name: code-review')
      // 旧占位进回收站（可恢复），禁用记录被清掉，不然目录会留个幽灵禁用项。
      await expect(access(join(dir, 'SKILL.md.disabled'))).rejects.toThrow()
      expect(await store.listDisabled()).toEqual([])
      const trash = await store.listTrash()
      expect(trash).toHaveLength(1)
      expect(trash[0].name).toBe('code-review')
      expect(trash[0].path.startsWith(join(home, 'skills', '.trash', 'code-review-'))).toBe(true)
      expect(trash[0].sourcePath).toBe(dir)
      expect(await store.listSources()).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('clears the placeholder invocation override so the fresh import lands enabled', async () => {
    // 迁移失败或手工恢复 sidecar 时会留下「.disabled 占位 + 指向 SKILL.md 的覆盖」
    // 这种组合。占位被搬走后若不同时清覆盖，新导入的技能会继承一条幽灵停用：
    // 台账已经删了，面板却显示停用，用户找不到任何可以「启用」的记录。
    const dir = await seedDisabledPlaceholder('code-review')
    await store.addInvocationOverride(join(dir, 'SKILL.md'))
    const skillMd = '---\nname: code-review\ndescription: Reviews code\n---\n\nbody'
    stubFetch([
      ['repos/example/repo/git/trees/tree1', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
      ] })],
      ['repos/example/repo/commits', jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })],
      ['repos/example/repo', jsonResponse({ default_branch: 'main' })],
      ['raw.githubusercontent.com/example/repo/abc123/skills/code-review/SKILL.md', new Response(skillMd, { status: 200 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, { repo: 'example/repo', paths: ['skills/code-review/SKILL.md'] }), res as never)
      expect(res.status).toBe(200)
      const created = res.json() as import('./protocol.ts').RepoImportResponse
      const prog = await waitForImportJob(created.jobId)
      expect(prog.status).toBe('done')
      expect(prog.imported.map((r) => r.name)).toEqual(['code-review'])
      // 新技能是启用态：没有覆盖指向它，台账也已清空。
      expect(await store.listInvocationOverrides()).toEqual([])
      expect(await store.listDisabled()).toEqual([])
      await expect(readFile(join(dir, 'SKILL.md'), 'utf8')).resolves.toContain('name: code-review')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('still skips a same-name directory that is not a disabled placeholder', async () => {
    // 同名目录里还有真实 SKILL.md、且没有对应的禁用记录：不是占位，不许动。
    const dir = join(home, 'skills', 'code-review')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: code-review\ndescription: real\n---\n', 'utf8')
    stubFetch([
      ['repos/example/repo/git/trees/tree1', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
      ] })],
      ['repos/example/repo/commits', jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })],
      ['repos/example/repo', jsonResponse({ default_branch: 'main' })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, { repo: 'example/repo', paths: ['skills/code-review/SKILL.md'] }), res as never)
      const created = res.json() as import('./protocol.ts').RepoImportResponse
      const prog = await waitForImportJob(created.jobId)
      expect(prog.status).toBe('done')
      expect(prog.skipped).toEqual([{ name: 'code-review', reason: 'exists' }])
      expect(prog.imported).toEqual([])
      expect(prog.replaced ?? []).toEqual([])
      // 原目录原封不动，也没进回收站。
      await expect(readFile(join(dir, 'SKILL.md'), 'utf8')).resolves.toContain('description: real')
      expect(await store.listTrash()).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // -------------------------------------------------------------- groups
  it('serves groups: user tags + system collections + origins', async () => {
    const tag = await store.saveTag({ name: 'web' })
    await store.setTagMembers(tag.id, ['demo-skill'])
    await store.addSourceSkill('superpowers', 'skills', '', undefined, 'demo-skill')
    await store.addSourceSkill('anthropics/skills', 'skills', '', undefined, 'pdf')
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.groups).handler(fakeReq('GET', SKILL_HUB_API.groups), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').GroupsResponse
    expect(body.tags.filter((t) => t.default !== true)).toHaveLength(1)
    expect(body.tags.find((t) => t.default !== true)).toMatchObject({ name: 'web', skillNames: ['demo-skill'] })
    expect(body.collections).toEqual([
      { name: 'anthropics/skills', skillNames: ['pdf'] },
      { name: 'superpowers', skillNames: ['demo-skill'] },
    ])
    expect(body.origins).toEqual({ 'demo-skill': 'superpowers', pdf: 'anthropics/skills' })
  })

  // ---------------------------------------------------------- tag
  it('creates and renames a tag', async () => {
    const created = new FakeResponse()
    await routeFor(SKILL_HUB_API.tag).handler(fakeReq('POST', SKILL_HUB_API.tag, { name: 'web' }), created as never)
    expect(created.status).toBe(200)
    const createdBody = created.json() as import('./protocol.ts').TagSaveResponse
    // 响应里含默认角色「通用」，新建的排在它后面。
    const createdTag = createdBody.tags.find((t) => t.default !== true)
    expect(createdTag).toMatchObject({ name: 'web' })
    const id = createdTag!.id
    const renamed = new FakeResponse()
    await routeFor(SKILL_HUB_API.tag).handler(fakeReq('POST', SKILL_HUB_API.tag, { id, name: 'frontend' }), renamed as never)
    expect(renamed.status).toBe(200)
    const renamedBody = renamed.json() as import('./protocol.ts').TagSaveResponse
    expect(renamedBody.tags.find((t) => t.id === id)).toMatchObject({ id, name: 'frontend' })
    const empty = new FakeResponse()
    await routeFor(SKILL_HUB_API.tag).handler(fakeReq('POST', SKILL_HUB_API.tag, { name: '  ' }), empty as never)
    expect(empty.status).toBe(400)
  })

  it('reports a 404 when renaming a tag that does not exist', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.tag).handler(fakeReq('POST', SKILL_HUB_API.tag, { id: 'no-such-id', name: 'x' }), res as never)
    expect(res.status).toBe(404)
  })

  it('deletes a tag', async () => {
    const created = new FakeResponse()
    await routeFor(SKILL_HUB_API.tag).handler(fakeReq('POST', SKILL_HUB_API.tag, { name: 'tmp' }), created as never)
    const createdBody = created.json() as import('./protocol.ts').TagSaveResponse
    const id = createdBody.tags.find((t) => t.default !== true)!.id
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.tagDelete).handler(fakeReq('POST', SKILL_HUB_API.tagDelete, { id }), res as never)
    expect(res.status).toBe(200)
    // 默认角色「通用」不可删，删普通 tag 后只剩它。
    const after = (res.json() as import('./protocol.ts').TagDeleteResponse).tags
    expect(after.filter((t) => t.default !== true)).toEqual([])
    expect(after.some((t) => t.default === true)).toBe(true)
  })

  it('sets tag members and drops names absent from the catalog', async () => {
    skills.snapshot = async () => ({ skills: [summary()], complete: true })
    const created = new FakeResponse()
    await routeFor(SKILL_HUB_API.tag).handler(fakeReq('POST', SKILL_HUB_API.tag, { name: 'web' }), created as never)
    const createdBody = created.json() as import('./protocol.ts').TagSaveResponse
    const id = createdBody.tags.find((t) => t.default !== true)!.id
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.tagMembers).handler(fakeReq('POST', SKILL_HUB_API.tagMembers, { id, skillNames: ['demo-skill', 'ghost-skill'] }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').TagMembersResponse
    expect(body.tags.find((t) => t.id === id)?.skillNames).toEqual(['demo-skill'])
  })

  // ------------------------------------------------------------- sources
  it('serves sources with derived origins, collections, and trash', async () => {
    await store.addSourceSkill('repo/a', 'skills', 'sha', undefined, 'one')
    await store.addSourceSkill('repo/a', 'skills', 'sha', undefined, 'two')
    await store.addTrash({ name: 'gone', path: join(home, 'skills', '.trash', 'gone-1'), movedAt: 5 })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sources).handler(fakeReq('GET', SKILL_HUB_API.sources), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourcesResponse
    expect(body.sources).toHaveLength(1)
    expect(body.sources[0].skills).toEqual(['one', 'two'])
    expect(body.origins).toEqual({ one: 'repo/a', two: 'repo/a' })
    expect(body.collections).toEqual([{ name: 'repo/a', skillNames: ['one', 'two'] }])
    expect(body.trash).toHaveLength(1)
  })

  it('checks a source: unchanged commit reports no update; changed commit diffs the tree', async () => {
    await store.addSourceSkill('repo/check-a', 'skills', 'same-sha', undefined, 'alpha')
    stubFetch([
      ['repos/repo/check-a/commits', jsonResponse({ sha: 'same-sha', commit: { tree: { sha: 't' } } })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, {}), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceCheckResponse
      expect(body.results).toHaveLength(1)
      expect(body.results[0]).toMatchObject({ repo: 'repo/check-a', changed: false, updated: [], deleted: [] })
    } finally {
      vi.unstubAllGlobals()
    }

    // A changed commit pulls the tree: alpha updated (manifest baseline), beta deleted.
    await store.addSourceSkill('repo/check-b', 'skills', 'old-sha', undefined, 'alpha')
    await store.addSourceSkill('repo/check-b', 'skills', 'old-sha', undefined, 'beta')
    await store.mergeSourceManifest('repo/check-b', { 'skills/alpha/SKILL.md': 10 })
    stubFetch([
      ['repos/repo/check-b/commits', jsonResponse({ sha: 'new-sha', commit: { tree: { sha: 'treeX' } } })],
      ['repos/repo/check-b/git/trees/treeX', jsonResponse({ tree: [
        { path: 'skills/alpha/SKILL.md', type: 'blob', size: 99 },
        { path: 'skills/alpha/tools.py', type: 'blob', size: 5 },
      ] })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/check-b' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceCheckResponse
      expect(body.results[0]).toMatchObject({ repo: 'repo/check-b', changed: true, commitSha: 'new-sha', updated: ['alpha'], deleted: ['beta'] })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not book the source-check throttle when the tree fetch fails', async () => {
    lastSourceCheck.clear()
    await store.addSourceSkill('repo/tree-fail', 'skills', 'old-sha', undefined, 'alpha')
    let treeCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/commits')) return jsonResponse({ sha: 'new-sha', commit: { tree: { sha: 'treeF' } } })
      if (url.includes('/git/trees/treeF')) {
        treeCalls += 1
        if (treeCalls === 1) return new Response('boom', { status: 500 })
        return jsonResponse({ tree: [{ path: 'skills/alpha/SKILL.md', type: 'blob', size: 10 }] })
      }
      return new Response('unexpected url: ' + url, { status: 599 })
    }))
    try {
      const first = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/tree-fail' }), first as never)
      const firstBody = first.json() as import('./protocol.ts').SourceCheckResponse
      expect(firstBody.results[0]?.error).toBeDefined()

      const second = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/tree-fail' }), second as never)
      const secondBody = second.json() as import('./protocol.ts').SourceCheckResponse
      expect(secondBody.results[0]?.throttled).toBeUndefined()
      expect(secondBody.results[0]?.error).toBeUndefined()
      expect(treeCalls).toBe(2)
    } finally {
      vi.unstubAllGlobals()
      lastSourceCheck.clear()
    }
  })

  it('detects local edits in a check and reports them as overwritten on sync', async () => {
    const dir = join(home, 'skills', 'tweak')
    await mkdir(dir, { recursive: true })
    const original = '---\nname: tweak\ndescription: local\n---\n\nbody v1\n'
    await writeFile(join(dir, 'SKILL.md'), original, 'utf8')
    await store.addSourceSkill('repo/local-a', 'skills', 'old-sha', undefined, 'tweak')
    const firstHash = await hashSkillAt(join(dir, 'SKILL.md'))
    expect(firstHash).toBeDefined()
    await store.setSourceSkillHash('repo/local-a', 'tweak', firstHash!)

    // 未改动：哈希与记录一致，不报本地改动。
    stubFetch([['repos/repo/local-a/commits', jsonResponse({ sha: 'old-sha', commit: { tree: { sha: 't' } } })]])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/local-a' }), res as never)
      const body = res.json() as import('./protocol.ts').SourceCheckResponse
      expect(body.results[0].localModified).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }

    // 本地改一个字节：check 必须指出来，且不受 5 分钟节流影响（本地信息不走网络）。
    await writeFile(join(dir, 'SKILL.md'), original + 'extra local line\n', 'utf8')
    stubFetch([['repos/repo/local-a/commits', jsonResponse({ sha: 'old-sha', commit: { tree: { sha: 't' } } })]])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/local-a' }), res as never)
      const body = res.json() as import('./protocol.ts').SourceCheckResponse
      expect(body.results[0].throttled).toBe(true)
      expect(body.results[0].localModified).toEqual(['tweak'])
    } finally {
      vi.unstubAllGlobals()
    }

    // 同步：覆盖前如实上报，落盘后哈希换成新内容的（下次不再误报）。
    const fresh = '---\nname: tweak\ndescription: fresh\n---\n\nnew body'
    stubFetch([
      ['repos/repo/local-a/commits', jsonResponse({ sha: 'new-sha', commit: { tree: { sha: 'treeL' } } })],
      ['repos/repo/local-a/git/trees/treeL', jsonResponse({ tree: [{ path: 'skills/tweak/SKILL.md', type: 'blob', size: 80 }] })],
      ['raw.githubusercontent.com/repo/local-a/new-sha/skills/tweak/SKILL.md', new Response(fresh, { status: 200 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync).handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'repo/local-a' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceSyncResponse
      expect(body.synced).toEqual(['tweak'])
      expect(body.overwritten).toEqual(['tweak'])
      const after = await store.getSource('repo/local-a')
      expect(after?.localHashes?.tweak).toBe(await hashSkillAt(join(dir, 'SKILL.md')))
      expect(after?.localHashes?.tweak).not.toBe(firstHash)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports a per-source check error without failing the batch', async () => {
    await store.addSourceSkill('repo/error-x', 'skills', 'old', undefined, 'one')
    stubFetch([
      ['repos/repo/error-x/commits', new Response('nope', { status: 404 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, {}), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceCheckResponse
      expect(body.results[0].error).toContain('404')
      expect(body.results[0].changed).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects an invalid repo on source check instead of checking every source', async () => {
    await store.addSourceSkill('repo/guard-a', 'skills', 'old', undefined, 'one')
    const fetchStub = vi.fn(async () => new Response('should not be called', { status: 599 }))
    vi.stubGlobal('fetch', fetchStub)
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck)
        .handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'not a repo' }), res as never)
      expect(res.status).toBe(400)
      expect(fetchStub).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('syncs a source to the latest commit, updating manifest and preserving disabled state', async () => {
    await store.addSourceSkill('repo/sync-a', 'skills', 'old-sha', undefined, 'docx')
    await store.addSourceSkill('repo/sync-a', 'skills', 'old-sha', undefined, 'pdf')
    await store.mergeSourceManifest('repo/sync-a', { 'skills/docx/SKILL.md': 10, 'skills/pdf/SKILL.md': 10 })
    const dir = join(home, 'skills', 'docx')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: docx\ndescription: old\n---', 'utf8')
    await store.addDisabled({ name: 'docx', description: 'old', path: join(dir, 'SKILL.md'), root: 'user-dsh', disabledAt: 1 })
    await store.addInvocationOverride(join(dir, 'SKILL.md'))

    stubFetch([
      ['repos/repo/sync-a/commits', jsonResponse({ sha: 'new-sha', commit: { tree: { sha: 'treeY' } } })],
      ['repos/repo/sync-a/git/trees/treeY', jsonResponse({ tree: [
        { path: 'skills/docx/SKILL.md', type: 'blob', size: 80 },
        { path: 'skills/pdf/SKILL.md', type: 'blob', size: 70 },
      ] })],
      ['raw.githubusercontent.com/repo/sync-a/new-sha/skills/docx/SKILL.md', new Response('---\nname: docx\ndescription: fresh\n---\n\nnew body', { status: 200 })],
      ['raw.githubusercontent.com/repo/sync-a/new-sha/skills/pdf/SKILL.md', new Response('---\nname: pdf\ndescription: fresh pdf\n---\n\nbody', { status: 200 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync).handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'repo/sync-a' }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceSyncResponse
      expect(body.synced).toEqual(['docx', 'pdf'])
      expect(body.failed).toEqual([])
      expect(body.commitSha).toBe('new-sha')
      // docx 保持停用：文件始终在位，靠 override 压住模型调用，内容照常更新。
      await expect(readFile(join(dir, 'SKILL.md'), 'utf8')).resolves.toContain('description: fresh')
      expect(await store.listInvocationOverrides()).toContain(join(dir, 'SKILL.md'))
      expect((await store.getDisabled('docx'))?.path).toBe(join(dir, 'SKILL.md'))
      await expect(access(join(home, 'skills', 'pdf', 'SKILL.md'))).resolves.toBeUndefined()
      const source = await store.getSource('repo/sync-a')
      expect(source?.commitSha).toBe('new-sha')
      expect(source?.manifest).toEqual({ 'skills/docx/SKILL.md': 80, 'skills/pdf/SKILL.md': 70 })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('discovers and imports a skill from another agent, leaving the origin untouched', async () => {
    const src = join(dir, '.claude', 'skills', 'borrowed')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'SKILL.md'), '---\nname: borrowed\ndescription: A borrowed skill for tests\n---\nbody\n', 'utf8')

    const listRes = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreign).handler(fakeReq('GET', SKILL_HUB_API.foreign), listRes as never)
    expect(listRes.status).toBe(200)
    const list = listRes.json() as import('./protocol.ts').ForeignListResponse
    expect(list.skills.map((skill) => skill.agent + ':' + skill.name)).toContain('claude-code:borrowed')
    expect(list.skills[0]?.existing).toBe(false)

    const importRes = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreignImport).handler(
      fakeReq('POST', SKILL_HUB_API.foreignImport, { items: [{ agent: 'claude-code', name: 'borrowed' }] }),
      importRes as never,
    )
    expect(importRes.status).toBe(200)
    const imported = importRes.json() as import('./protocol.ts').ForeignImportResponse
    expect(imported.imported).toEqual(['borrowed'])
    expect(imported.failed).toEqual([])
    await expect(access(join(home, 'skills', 'borrowed', 'SKILL.md'))).resolves.toBeUndefined()
    // 外部目录是别的 agent 的资产：只读扫描 + 复制，原件必须原样在。
    await expect(readFile(join(src, 'SKILL.md'), 'utf8')).resolves.toContain('name: borrowed')
  })

  it('skips an already-installed name and rejects one that is not there', async () => {
    const src = join(dir, '.codex', 'skills', 'taken')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'SKILL.md'), '---\nname: taken\ndescription: Already installed skill\n---\nbody\n', 'utf8')
    // 本地已有同名技能：发现时就要标 exists，导入时必须跳过而不是覆盖。
    const local = join(home, 'skills', 'taken')
    await mkdir(local, { recursive: true })
    await writeFile(join(local, 'SKILL.md'), '---\nname: taken\ndescription: local copy\n---\nlocal\n', 'utf8')

    const listRes = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreign).handler(fakeReq('GET', SKILL_HUB_API.foreign), listRes as never)
    const list = listRes.json() as import('./protocol.ts').ForeignListResponse
    expect(list.skills.find((skill) => skill.name === 'taken')?.existing).toBe(true)

    const importRes = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreignImport).handler(
      fakeReq('POST', SKILL_HUB_API.foreignImport, { items: [{ agent: 'codex', name: 'taken' }, { agent: 'codex', name: 'ghost' }] }),
      importRes as never,
    )
    expect(importRes.status).toBe(200)
    const imported = importRes.json() as import('./protocol.ts').ForeignImportResponse
    expect(imported.imported).toEqual([])
    expect(imported.skipped.map((entry) => entry.name)).toEqual(['taken'])
    expect(imported.failed.map((entry) => entry.name)).toEqual(['ghost'])
    // 本地那份不能被改写。
    await expect(readFile(join(local, 'SKILL.md'), 'utf8')).resolves.toContain('local copy')
  })

  it('takes over a disabled placeholder instead of failing on a non-empty target', async () => {
    const src = join(dir, '.claude', 'skills', 'ph')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'SKILL.md'), '---\nname: ph\ndescription: Fresh copy from another agent\n---\nfresh\n', 'utf8')
    // 本地已有同名禁用占位：目标目录非空，裸 rename 会 ENOTEMPTY。
    const localDir = join(home, 'skills', 'ph')
    await mkdir(localDir, { recursive: true })
    const disabledPath = join(localDir, 'SKILL.md.disabled')
    await writeFile(disabledPath, '---\nname: ph\ndescription: old disabled copy\n---\nold\n', 'utf8')
    await store.addDisabled({ name: 'ph', description: 'old', path: disabledPath, root: 'user-dsh', disabledAt: 1 })

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreignImport).handler(
      fakeReq('POST', SKILL_HUB_API.foreignImport, { items: [{ agent: 'claude-code', name: 'ph' }] }),
      res as never,
    )
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').ForeignImportResponse
    expect(body.failed).toEqual([])
    expect(body.imported).toEqual(['ph'])
    expect(body.replaced).toEqual(['ph'])
    // 新内容启用态就位，禁用记录清掉，旧内容在回收站里可恢复。
    await expect(access(join(localDir, 'SKILL.md'))).resolves.toBeUndefined()
    expect(await store.getDisabled('ph')).toBeUndefined()
    expect((await store.listTrash()).some((entry) => entry.name === 'ph')).toBe(true)
  })

  it('does not report a disabled placeholder as already-existing', async () => {
    const src = join(dir, '.claude', 'skills', 'ph2')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'SKILL.md'), '---\nname: ph2\ndescription: Fresh copy\n---\nfresh\n', 'utf8')
    // 只有禁用占位：目录在，但没有启用态的发现文件。
    const localDir = join(home, 'skills', 'ph2')
    await mkdir(localDir, { recursive: true })
    await writeFile(join(localDir, 'SKILL.md.disabled'), '---\nname: ph2\ndescription: old\n---\nold\n', 'utf8')

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.foreign).handler(fakeReq('GET', SKILL_HUB_API.foreign), res as never)
    const body = res.json() as import('./protocol.ts').ForeignListResponse
    // 标成「已存在」会让用户根本选不了，而实际上导入时会接管这个占位。
    expect(body.skills.find((skill) => skill.name === 'ph2')?.existing).toBe(false)
  })

  it('follows upstream deletion into the trash and restores it', async () => {
    const dir = join(home, 'skills', 'gone-skill')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: gone-skill\ndescription: x\n---', 'utf8')
    await store.addSourceSkill('repo/delete-a', 'skills', 'sha', undefined, 'gone-skill')
    await store.addSourceSkill('repo/delete-a', 'skills', 'sha', undefined, 'keeper')

    stubFetch([])
    const del = new FakeResponse()
    try {
      await routeFor(SKILL_HUB_API.sourceDelete).handler(fakeReq('POST', SKILL_HUB_API.sourceDelete, { repo: 'repo/delete-a', skills: ['gone-skill'] }), del as never)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(del.status).toBe(200)
    const delBody = del.json() as import('./protocol.ts').SourceDeleteResponse
    expect(delBody.trashed).toEqual(['gone-skill'])
    expect(delBody.failed).toEqual([])
    await expect(access(dir)).rejects.toThrow()
    expect((await store.listTrash()).map((entry) => entry.name)).toEqual(['gone-skill'])
    const source = await store.getSource('repo/delete-a')
    expect(source?.skills).toEqual(['keeper'])

    const restore = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceRestore).handler(fakeReq('POST', SKILL_HUB_API.sourceRestore, { name: 'gone-skill' }), restore as never)
    expect(restore.status).toBe(200)
    await expect(access(join(home, 'skills', 'gone-skill', 'SKILL.md'))).resolves.toBeUndefined()
    expect(await store.listTrash()).toEqual([])
    // 恢复后技能重新挂回来源记录（下一次检查会如实提示上游仍无此技能）。
    expect((await store.getSource('repo/delete-a'))?.skills).toEqual(['gone-skill', 'keeper'])

    // restoring again collides with the existing directory
    const again = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceRestore).handler(fakeReq('POST', SKILL_HUB_API.sourceRestore, { name: 'gone-skill' }), again as never)
    expect(again.status).toBe(404)
  })

  it('refuses to restore a trashed skill when another form already occupies the name', async () => {
    const trash = join(home, 'skills', '.trash')
    const trashed = join(trash, 'dup-restore-1')
    await mkdir(trashed, { recursive: true })
    await writeFile(join(trashed, 'SKILL.md'), '---\nname: dup-restore\ndescription: old\n---', 'utf8')
    await store.addTrash({ name: 'dup-restore', path: trashed, movedAt: 1, sourcePath: join(home, 'skills', 'dup-restore') })
    // 同名扁平形态占着名字，但精确目标路径不存在：旧实现会放行并制造重名。
    await writeFile(join(home, 'skills', 'dup-restore.md'), '---\nname: dup-restore\ndescription: flat\n---', 'utf8')

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceRestore).handler(fakeReq('POST', SKILL_HUB_API.sourceRestore, { name: 'dup-restore' }), res as never)
    expect(res.status).toBe(409)
    expect((await store.listTrash()).map((entry) => entry.name)).toEqual(['dup-restore'])
    await expect(access(trashed)).resolves.toBeUndefined()
  })

  it('keeps tag membership when clearing trash of a name still owned by an active skill', async () => {
    const tag = await store.saveTag({ name: 'role-keep' })
    await store.setTagMembers(tag.id, ['dup-live'])
    const trashed = join(home, 'skills', '.trash', 'dup-live-1')
    await mkdir(trashed, { recursive: true })
    await writeFile(join(trashed, 'SKILL.md'), '---\nname: dup-live\ndescription: old\n---', 'utf8')
    await store.addTrash({ name: 'dup-live', path: trashed, movedAt: 1, sourcePath: join(home, 'skills', 'dup-live') })
    skills.snapshot = async () => ({ skills: [summary({ name: 'dup-live' })], complete: true })

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceTrashClear).handler(fakeReq('POST', SKILL_HUB_API.sourceTrashClear), res as never)
    expect(res.status).toBe(200)
    expect((await store.getTag(tag.id))?.skillNames).toEqual(['dup-live'])
  })

  it('clears the trash permanently and keeps failed entries', async () => {
    const trash = join(home, 'skills', '.trash')
    await mkdir(trash, { recursive: true })
    const goneDir = join(trash, 'gone-skill-1')
    await mkdir(goneDir, { recursive: true })
    await writeFile(join(goneDir, 'SKILL.md'), '---\nname: gone-skill\ndescription: x\n---', 'utf8')
    await store.addTrash({ name: 'gone-skill', path: goneDir, movedAt: 1, sourcePath: join(home, 'skills', 'gone-skill') })
    await store.addTrash({ name: 'outside', path: '/tmp/.trash-outside/outside-1', movedAt: 2, sourcePath: '/tmp/skills/outside' })
    const invalidate = vi.fn()
    deps.invalidate = invalidate

    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceTrashClear).handler(fakeReq('POST', SKILL_HUB_API.sourceTrashClear), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourceTrashClearResponse
    expect(body.deleted).toEqual(['gone-skill'])
    expect(body.failed).toHaveLength(1)
    await expect(access(goneDir)).rejects.toThrow()
    expect((await store.listTrash()).map((entry) => entry.name)).toEqual(['outside'])
    expect(invalidate).toHaveBeenCalledTimes(1)
  })

  // --------------------------- 同名双形态 / 陈旧禁用记录（issue #16 类，实测 G5/G7/G8）
  it('clears a stale disabled record without touching the disk', async () => {
    // 文件已不在，但台账/策略还在：启用只需清策略，不再有「找占位自愈」这一步。
    const stale = join(home, 'skills', 'code-review', 'SKILL.md')
    await store.addDisabled({ name: 'code-review', description: 'stub', path: stale, root: 'user-dsh', disabledAt: 1 })
    await store.addInvocationOverride(stale)
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'code-review', enabled: true }), res as never)
    expect(res.status).toBe(200)
    expect(await store.getDisabled('code-review')).toBeUndefined()
    expect(await store.listInvocationOverrides()).toEqual([])
  })

  it('drops a fully stale disabled record so the name becomes usable again', async () => {
    await store.addDisabled({ name: 'ghost', description: 'x', path: join(home, 'skills', 'ghost', 'SKILL.md.disabled'), root: 'user-dsh', disabledAt: 1 })
    // 记录还在时，新建同名技能被 409 挡住。
    const blocked = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'ghost', description: 'x' }), blocked as never)
    expect(blocked.status).toBe(409)
    // 启用直接清掉台账与策略，不再因文件缺失而 409。
    const enable = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'ghost', enabled: true }), enable as never)
    expect(enable.status).toBe(200)
    expect(await store.getDisabled('ghost')).toBeUndefined()
    // 名字已释放：新建成功，再次启用则报「不是禁用态」。
    const created = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'ghost', description: 'x' }), created as never)
    expect(created.status).toBe(201)
    await expect(access(join(home, 'skills', 'ghost', 'SKILL.md'))).resolves.toBeUndefined()
    const again = new FakeResponse()
    await routeFor(SKILL_HUB_API.toggle).handler(fakeReq('POST', SKILL_HUB_API.toggle, { name: 'ghost', enabled: true }), again as never)
    expect(again.status).toBe(404)
  })

  it('deletes a stale disabled record instead of failing on the missing file', async () => {
    const tag = await store.saveTag({ name: 'scene-x' })
    await store.setTagMembers(tag.id, ['ghost'])
    await store.addDisabled({ name: 'ghost', description: 'x', path: join(home, 'skills', 'ghost', 'SKILL.md.disabled'), root: 'user-dsh', disabledAt: 1 })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.skillDelete).handler(fakeReq('POST', SKILL_HUB_API.skillDelete, { name: 'ghost' }), res as never)
    expect(res.status).toBe(200)
    expect(await store.getDisabled('ghost')).toBeUndefined()
    expect((await store.getTag(tag.id))?.skillNames).toEqual([])
  })

  it('flags two discovery forms occupying the same skill name in one root', async () => {
    // 目录包与扁平文件同名：注册表只给一个，另一个静默不可达 → 必须报诊断。
    await writeFile(join(home, 'skills', 'dup-skill.md'), '---\nname: dup-skill\ndescription: flat one\n---', 'utf8')
    await mkdir(join(home, 'skills', 'dup-skill'), { recursive: true })
    await writeFile(join(home, 'skills', 'dup-skill', 'SKILL.md'), '---\nname: dup-skill\ndescription: bundle one\n---', 'utf8')
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.catalog).handler(fakeReq('GET', SKILL_HUB_API.catalog), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as CatalogResponse
    const collisions = body.diagnostics.filter((d) => d.reason.includes('registers the same name'))
    expect(collisions.map((d) => d.path).sort()).toEqual([
      join(home, 'skills', 'dup-skill.md'),
      join(home, 'skills', 'dup-skill', 'SKILL.md'),
    ].sort())
    expect(collisions[0].reason).toContain('"dup-skill"')
  })

  it('reclaims unreferenced trash directories when clearing the trash', async () => {
    const trash = join(home, 'skills', '.trash')
    await mkdir(join(trash, 'foo-1'), { recursive: true })
    await mkdir(join(trash, 'foo-2'), { recursive: true })
    // 名字索引只剩最新那条；foo-1 已经没有任何记录指得到它。
    await store.addTrash({ name: 'foo', path: join(trash, 'foo-2'), movedAt: 2, sourcePath: join(home, 'skills', 'foo') })
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceTrashClear).handler(fakeReq('POST', SKILL_HUB_API.sourceTrashClear), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourceTrashClearResponse
    expect(body.deleted).toEqual(['foo'])
    expect(body.orphans).toEqual([join(trash, 'foo-1')])
    await expect(access(join(trash, 'foo-1'))).rejects.toThrow()
    await expect(access(join(trash, 'foo-2'))).rejects.toThrow()
  })

  // ------------------------- 导入/同步/删除/新建 遇到扁平形态（issue #16 类，实测 G1–G4）
  /** 造一个「扁平已禁用占位」：`<name>.md.disabled` + 指向它的 sidecar 记录。 */
  async function seedFlatDisabledPlaceholder(name: string) {
    const flat = join(home, 'skills', name + '.md.disabled')
    await writeFile(flat, `---\nname: ${name}\ndescription: stub\n---\n`, 'utf8')
    await store.addDisabled({ name, description: 'stub', path: flat, root: 'user-dsh', disabledAt: Date.now() })
    return flat
  }

  it('imports over a flat disabled placeholder instead of leaving it behind', async () => {
    const flat = await seedFlatDisabledPlaceholder('code-review')
    const skillMd = '---\nname: code-review\ndescription: Reviews code\n---\n\nbody'
    stubFetch([
      ['repos/example/repo/git/trees/tree1', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
      ] })],
      ['repos/example/repo/commits', jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })],
      ['repos/example/repo', jsonResponse({ default_branch: 'main' })],
      ['raw.githubusercontent.com/example/repo/abc123/skills/code-review/SKILL.md', new Response(skillMd, { status: 200 })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.repoImport).handler(fakeReq('POST', SKILL_HUB_API.repoImport, { repo: 'example/repo', paths: ['skills/code-review/SKILL.md'] }), res as never)
      const created = res.json() as import('./protocol.ts').RepoImportResponse
      const prog = await waitForImportJob(created.jobId)
      expect(prog.status).toBe('done')
      expect(prog.skipped).toEqual([])
      expect(prog.imported.map((r) => r.name)).toEqual(['code-review'])
      // 关键差异：扁平占位不再「看不见」——它被移入回收站、如实上报，真技能落地。
      expect(prog.replaced).toEqual(['code-review'])
      await expect(access(flat)).rejects.toThrow()
      await expect(readFile(join(home, 'skills', 'code-review', 'SKILL.md'), 'utf8')).resolves.toContain('name: code-review')
      expect(await store.listDisabled()).toEqual([])
      expect((await store.listTrash()).map((entry) => entry.name)).toEqual(['code-review'])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  /** 同步一个已跟踪技能所需的 fetch 桩（tree + commit + raw）。 */
  function stubSyncFetch(): void {
    stubFetch([
      ['repos/example/repo/git/trees/tree1', jsonResponse({ tree: [
        { path: 'skills/code-review/SKILL.md', type: 'blob', size: 60 },
      ] })],
      ['repos/example/repo/commits', jsonResponse({ sha: 'abc123', commit: { tree: { sha: 'tree1' } } })],
      ['raw.githubusercontent.com/example/repo/abc123/skills/code-review/SKILL.md', new Response('---\nname: code-review\ndescription: upstream\n---\n', { status: 200 })],
    ])
  }

  it('syncs a flat-stored skill into the bundle slot instead of leaving both', async () => {
    await writeFile(join(home, 'skills', 'code-review.md'), '---\nname: code-review\ndescription: flat\n---\n', 'utf8')
    await store.addSourceSkill('example/repo', 'skills', '', 'main', 'code-review')
    stubSyncFetch()
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync).handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'example/repo' }), res as never)
      expect(res.status).toBe(200)
      expect((res.json() as import('./protocol.ts').SourceSyncResponse).synced).toEqual(['code-review'])
      // 旧扁平文件必须先让开，否则同名两形态并存（注册表只会给一个）。
      await expect(access(join(home, 'skills', 'code-review.md'))).rejects.toThrow()
      await expect(readFile(join(home, 'skills', 'code-review', 'SKILL.md'), 'utf8')).resolves.toContain('description: upstream')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('syncs a flat hub-disabled skill and repoints its record at the new bundle', async () => {
    const flat = await seedFlatDisabledPlaceholder('code-review')
    await store.addSourceSkill('example/repo', 'skills', '', 'main', 'code-review')
    stubSyncFetch()
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync).handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'example/repo' }), res as never)
      expect(res.status).toBe(200)
      // 旧扁平 .disabled 作为输入也能收敛到新策略：同步后是 SKILL.md + override。
      const bundle = join(home, 'skills', 'code-review', 'SKILL.md')
      await expect(access(bundle)).resolves.toBeUndefined()
      await expect(access(flat)).rejects.toThrow()
      expect((await store.getDisabled('code-review'))?.path).toBe(bundle)
      expect(await store.listInvocationOverrides()).toContain(bundle)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a bundle-disabled skill disabled after syncing it again', async () => {
    // 记录本来就指向目录包形态（`<name>/SKILL.md.disabled`）：让位步骤会把记录删掉，
    // 若只在「path 变了」时写回，这里就会连禁用状态和记录一起丢掉（活体实测抓到过）。
    const dir = join(home, 'skills', 'code-review')
    await mkdir(dir, { recursive: true })
    const bundleDisabled = join(dir, 'SKILL.md.disabled')
    await writeFile(bundleDisabled, '---\nname: code-review\ndescription: old\n---\n', 'utf8')
    await store.addDisabled({ name: 'code-review', description: 'old', path: bundleDisabled, root: 'user-dsh', disabledAt: 1 })
    await store.addSourceSkill('example/repo', 'skills', '', 'main', 'code-review')
    stubSyncFetch()
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync).handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'example/repo' }), res as never)
      expect((res.json() as import('./protocol.ts').SourceSyncResponse).synced).toEqual(['code-review'])
      const bundle = join(dir, 'SKILL.md')
      await expect(access(bundle)).resolves.toBeUndefined()
      expect((await store.getDisabled('code-review'))?.path).toBe(bundle)
      expect(await store.listInvocationOverrides()).toContain(bundle)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('follows an upstream delete for a flat-stored skill', async () => {
    const flat = join(home, 'skills', 'code-review.md')
    await writeFile(flat, '---\nname: code-review\ndescription: flat\n---\n', 'utf8')
    await store.addSourceSkill('example/repo', 'skills', 'abc', undefined, 'code-review')
    stubFetch([])
    const res = new FakeResponse()
    try {
      await routeFor(SKILL_HUB_API.sourceDelete).handler(fakeReq('POST', SKILL_HUB_API.sourceDelete, { repo: 'example/repo', skills: ['code-review'] }), res as never)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourceDeleteResponse
    expect(body.failed).toEqual([])
    expect(body.trashed).toEqual(['code-review'])
    await expect(access(flat)).rejects.toThrow()
    expect((await store.listTrash())[0]?.sourcePath).toBe(flat)
  })

  it('advances the source snapshot after following an upstream deletion', async () => {
    const dir = join(home, 'skills', 'gone-skill')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: gone-skill\ndescription: x\n---', 'utf8')
    await store.addSourceSkill('repo/delete-b', 'skills', 'old-sha', undefined, 'gone-skill')
    await store.addSourceSkill('repo/delete-b', 'skills', 'old-sha', undefined, 'keeper')
    await store.mergeSourceManifest('repo/delete-b', { 'skills/keeper/SKILL.md': 10 }, 'skills/keeper')
    stubFetch([
      ['repos/repo/delete-b/commits', () => jsonResponse({ sha: 'new-sha', commit: { tree: { sha: 'tree-del' } } })],
      ['repos/repo/delete-b/git/trees/tree-del', () => jsonResponse({ tree: [
        { path: 'skills/keeper/SKILL.md', type: 'blob', size: 10 },
      ] })],
    ])
    lastSourceCheck.set('repo/delete-b', Date.now())
    try {
      const del = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceDelete).handler(fakeReq('POST', SKILL_HUB_API.sourceDelete, { repo: 'repo/delete-b', skills: ['gone-skill'] }), del as never)
      expect(del.status).toBe(200)
      // 其余技能已与目标 tree 对齐，跟进删除后基线应推进，避免永久“有更新”空徽章。
      expect((await store.getSource('repo/delete-b'))?.commitSha).toBe('new-sha')
      expect(lastSourceCheck.has('repo/delete-b')).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      lastSourceCheck.clear()
    }
  })

  it('refuses to create a skill whose name is taken by a flat file on disk', async () => {
    // frontmatter 坏 → 注册表看不见它，但名字确实被占了；建目录会立刻造出同名两形态。
    await writeFile(join(home, 'skills', 'foo.md'), 'not a frontmatter file', 'utf8')
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'foo', description: 'x' }), res as never)
    expect(res.status).toBe(409)
    expect(String((res.json() as { error: string }).error)).toContain('occupies this name on disk')
    await expect(access(join(home, 'skills', 'foo'))).rejects.toThrow()
  })

  it('refuses to create a skill whose name is held by a disabled placeholder', async () => {
    // 有 sidecar 记录时走既有的「先重新启用」提示；没有记录（记录丢失/手改过）
    // 时以前会直接建档造出同名两形态，现在由磁盘占位检查兜住。
    await writeFile(join(home, 'skills', 'foo.md.disabled'), '---\nname: foo\ndescription: stub\n---\n', 'utf8')
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'foo', description: 'x' }), res as never)
    expect(res.status).toBe(409)
    expect(String((res.json() as { error: string }).error)).toContain('disabled placeholder')
    await expect(access(join(home, 'skills', 'foo'))).rejects.toThrow()
    // 有记录时保持原有提示口径。
    await seedFlatDisabledPlaceholder('bar')
    const withRecord = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'bar', description: 'x' }), withRecord as never)
    expect(withRecord.status).toBe(409)
    expect(String((withRecord.json() as { error: string }).error)).toContain('re-enable it from the disabled list first')
  })

  it('patches display toggles on the config route', async () => {
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.config).handler(fakeReq('POST', SKILL_HUB_API.config, { showUseCount: false }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').ConfigResponse
    expect(body.config.showUseCount).toBe(false)
    const bad = new FakeResponse()
    await routeFor(SKILL_HUB_API.config).handler(fakeReq('POST', SKILL_HUB_API.config, { showUseTime: 'x' }), bad as never)
    expect(bad.status).toBe(400)
  })

  it('rejects path traversal and untracked names in source delete', async () => {
    // A tracked skill plus an untracked name and a `..`-bearing name.
    await mkdir(join(home, 'skills', 'tracked-skill'), { recursive: true })
    await writeFile(join(home, 'skills', 'tracked-skill', 'SKILL.md'), '---\nname: tracked-skill\ndescription: x\n---', 'utf8')
    // The traversal target lives OUTSIDE the writable root; it must survive.
    const victim = join(dir, 'victim-dir')
    await mkdir(victim, { recursive: true })
    await writeFile(join(victim, 'keep.txt'), 'keep', 'utf8')
    await store.addSourceSkill('repo/guard', 'skills', 'abc', undefined, 'tracked-skill')

    const res = new FakeResponse()
    stubFetch([])
    try {
      await routeFor(SKILL_HUB_API.sourceDelete).handler(fakeReq('POST', SKILL_HUB_API.sourceDelete, {
        repo: 'repo/guard',
        skills: ['../victim-dir', 'not-tracked', 'tracked-skill'],
      }), res as never)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourceDeleteResponse
    expect(body.trashed).toEqual(['tracked-skill'])
    expect(body.failed.map((f) => f.name)).toEqual(['../victim-dir', 'not-tracked'])
    // The out-of-root directory was never renamed.
    await expect(access(join(victim, 'keep.txt'))).resolves.toBeUndefined()
  })

  it('keeps the old commit snapshot when a sync partially fails', async () => {
    await mkdir(join(home, 'skills', 'a-skill'), { recursive: true })
    await writeFile(join(home, 'skills', 'a-skill', 'SKILL.md'), '---\nname: a-skill\ndescription: x\n---', 'utf8')
    await store.addSourceSkill('repo/partial', 'skills', 'oldcommit', undefined, 'a-skill')
    await store.addSourceSkill('repo/partial', 'skills', 'oldcommit', undefined, 'b-skill')
    // Upstream only still has a-skill; b-skill is missing → that item fails.
    stubFetch([
      ['repos/repo/partial/commits', jsonResponse({ sha: 'newcommit', commit: { tree: { sha: 't2' } } })],
      ['repos/repo/partial/git/trees/t2', jsonResponse({ tree: [
        { path: 'skills/a-skill/SKILL.md', type: 'blob', size: 40 },
      ] })],
      ['raw.githubusercontent.com/repo/partial/newcommit/skills/a-skill/SKILL.md', new Response('---\nname: a-skill\ndescription: x\n---', { status: 200 })],
    ])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceSync).handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'repo/partial' }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourceSyncResponse
    expect(body.synced).toEqual(['a-skill'])
    expect(body.failed.map((f) => f.name)).toEqual(['b-skill'])
    // The snapshot must NOT advance: the next check still diffs the tree and
    // re-reports b-skill instead of silently hiding the stale copy.
    expect((await store.getSource('repo/partial'))?.commitSha).toBe('oldcommit')
  })

  it('keeps the old commit snapshot when only a subset is synced', async () => {
    for (const name of ['a-skill', 'b-skill']) {
      await mkdir(join(home, 'skills', name), { recursive: true })
      await writeFile(join(home, 'skills', name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: x\n---', 'utf8')
    }
    await store.addSourceSkill('repo/subset', 'skills', 'oldcommit', undefined, 'a-skill')
    await store.addSourceSkill('repo/subset', 'skills', 'oldcommit', undefined, 'b-skill')
    await store.mergeSourceManifest('repo/subset', { 'skills/a-skill/SKILL.md': 10 }, 'skills/a-skill')
    await store.mergeSourceManifest('repo/subset', { 'skills/b-skill/SKILL.md': 10 }, 'skills/b-skill')
    stubFetch([
      ['repos/repo/subset/commits', () => jsonResponse({ sha: 'newcommit', commit: { tree: { sha: 't2' } } })],
      ['repos/repo/subset/git/trees/t2', () => jsonResponse({ tree: [
        { path: 'skills/a-skill/SKILL.md', type: 'blob', size: 100 },
        { path: 'skills/b-skill/SKILL.md', type: 'blob', size: 100 },
      ] })],
      ['raw.githubusercontent.com/repo/subset/newcommit/skills/a-skill/SKILL.md', new Response('---\nname: a-skill\ndescription: x\n---', { status: 200 })],
    ])
    lastSourceCheck.set('repo/subset', Date.now())
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync)
        .handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'repo/subset', skills: ['a-skill'] }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceSyncResponse
      expect(body.synced).toEqual(['a-skill'])
      expect(body.failed).toEqual([])
      // 只同步了一个技能，来源级 commit 基线必须保持旧值，响应也不能谎报 latest。
      expect(body.commitSha).toBe('oldcommit')
      expect((await store.getSource('repo/subset'))?.commitSha).toBe('oldcommit')
      // 同步改变了磁盘事实，旧节流必须清掉，下一次检查才能立即看到 b-skill。
      expect(lastSourceCheck.has('repo/subset')).toBe(false)

      // 下一次检查必须还能报告没同步的 b-skill。
      lastSourceCheck.clear()
      const check = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceCheck)
        .handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/subset' }), check as never)
      const checkBody = check.json() as import('./protocol.ts').SourceCheckResponse
      expect(checkBody.results[0]).toMatchObject({ repo: 'repo/subset', changed: true, updated: ['b-skill'] })
    } finally {
      vi.unstubAllGlobals()
      lastSourceCheck.clear()
    }
  })

  it('does not advance the commit snapshot for an empty selection', async () => {
    await mkdir(join(home, 'skills', 'a-skill'), { recursive: true })
    await writeFile(join(home, 'skills', 'a-skill', 'SKILL.md'), '---\nname: a-skill\ndescription: x\n---', 'utf8')
    await store.addSourceSkill('repo/empty', 'skills', 'oldcommit', undefined, 'a-skill')
    await store.mergeSourceManifest('repo/empty', { 'skills/a-skill/SKILL.md': 10 }, 'skills/a-skill')
    stubFetch([
      ['repos/repo/empty/commits', jsonResponse({ sha: 'newcommit', commit: { tree: { sha: 't2' } } })],
      ['repos/repo/empty/git/trees/t2', jsonResponse({ tree: [
        { path: 'skills/a-skill/SKILL.md', type: 'blob', size: 100 },
      ] })],
    ])
    try {
      const res = new FakeResponse()
      await routeFor(SKILL_HUB_API.sourceSync)
        .handler(fakeReq('POST', SKILL_HUB_API.sourceSync, { repo: 'repo/empty', skills: [] }), res as never)
      expect(res.status).toBe(200)
      const body = res.json() as import('./protocol.ts').SourceSyncResponse
      expect(body.synced).toEqual([])
      expect(body.commitSha).toBe('oldcommit')
      expect((await store.getSource('repo/empty'))?.commitSha).toBe('oldcommit')
    } finally {
      vi.unstubAllGlobals()
      lastSourceCheck.clear()
    }
  })

  it('refuses to overwrite a broken same-name directory on create', async () => {
    await mkdir(join(home, 'skills', 'broken-dir'), { recursive: true })
    await writeFile(join(home, 'skills', 'broken-dir', 'SKILL.md'), '# not a valid skill', 'utf8')
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.create).handler(fakeReq('POST', SKILL_HUB_API.create, { name: 'broken-dir' }), res as never)
    expect(res.status).toBe(409)
    // The original broken file must still be there, untouched.
    expect(await readFile(join(home, 'skills', 'broken-dir', 'SKILL.md'), 'utf8')).toBe('# not a valid skill')
  })

  it('backfills an unverified source snapshot on first check', async () => {
    await store.addSourceSkill('repo/verify-me', 'skills', '', undefined, 's1')
    stubFetch([
      ['repos/repo/verify-me/commits', jsonResponse({ sha: 'v1', commit: { tree: { sha: 'tv' } } })],
    ])
    const res = new FakeResponse()
    await routeFor(SKILL_HUB_API.sourceCheck).handler(fakeReq('POST', SKILL_HUB_API.sourceCheck, { repo: 'repo/verify-me' }), res as never)
    expect(res.status).toBe(200)
    const body = res.json() as import('./protocol.ts').SourceCheckResponse
    expect(body.results[0]).toMatchObject({ repo: 'repo/verify-me', changed: false, unverified: true, commitSha: 'v1' })
    // Snapshot backfilled, so the next check has a real baseline.
    expect((await store.getSource('repo/verify-me'))?.commitSha).toBe('v1')
  })

})

describe('skill-hub API surface', () => {
  let dir: string
  let home: string
  let store: SkillHubStore
  let deps: SkillHubRouteDeps

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-skill-hub-api-'))
    home = join(dir, 'home')
    await mkdir(join(home, 'skills'), { recursive: true })
    store = new SkillHubStore(statePath(home))
    deps = { skills: { snapshot: async () => ({ skills: [], complete: true }), get: async () => undefined }, store, home, userHome: dir }
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('keeps every path inside the family root and registered', () => {
    const routes = makeRoutes(deps)
    const registered = new Set(routes.filter((route) => route.kind === 'exact').map((route) => route.path))
    const declared = Object.values(SKILL_HUB_API)
    for (const path of declared) expect(path.startsWith(SKILL_HUB_API_ROOT + '/')).toBe(true)
    // 常量与注册表互为子集：一个声明了没注册（客户端必然 404），或注册了没声明
    // （客户端永远调不到），都是漂移。
    expect([...registered].sort()).toEqual([...declared].sort())
  })

  it('pairs the market update check with the sync that acts on it', () => {
    // 曾经的坑：check 在 /market/check，sync 在 /market/source/sync，
    // 写客户端时很容易把同步写成 /market/sync（未命中路径还会回 401）。
    expect(SKILL_HUB_API.marketCheck).toBe('/api/skill-hub/market/source/check')
    for (const path of [SKILL_HUB_API.marketCheck, SKILL_HUB_API.marketSync]) {
      expect(path.startsWith('/api/skill-hub/market/source/')).toBe(true)
    }
  })

  it('registers one 404 catch-all covering the whole family', async () => {
    const routes = makeRoutes(deps)
    const catchAll = routes.filter((route) => route.kind === 'prefix')
    expect(catchAll).toHaveLength(1)
    expect(catchAll[0].path).toBe(SKILL_HUB_API_ROOT)
    // 未知路径给出写明路径的 404，而不是让请求落到宿主 fallback 的 401。
    const res = new FakeResponse()
    await catchAll[0].handler(fakeReq('GET', '/api/skill-hub/market/sync'), res as never)
    expect(res.status).toBe(404)
    expect((res.json() as ErrorResponse).error).toContain('/api/skill-hub/market/sync')
  })
})
