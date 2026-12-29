/**
 * Plugin lifecycle: asynchronous work started from `apply()` must not touch the
 * context after the fiber unloaded. Issue #19 was a cold-start abort —
 * `cannot get required service "systemPrompt" in inactive context` — when the
 * stats wiring settled after a config-driven reload had torn the plugin down.
 *
 * Issue #24 is the mirror image on the way out: an agent-layer skill-provider
 * registration that is not released with the fiber survives the in-process
 * profile replay a market self-update performs, and the new fiber then throws
 * "already registered in this scope".
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { apply } from './index.ts'

/** Agent double: a second live provider on the same layer throws, like dsh-skill's NamedEntries. */
function fakeAgent(id: string) {
  const agent = {
    id,
    live: 0,
    ctx: {
      get: (name: string) =>
        name === 'skills'
          ? {
              registerProvider: () => {
                if (agent.live > 0) {
                  throw new Error('a skill provider named "skill-hub" is already registered in this scope')
                }
                agent.live += 1
                return () => {
                  agent.live -= 1
                }
              },
            }
          : undefined,
    },
  }
  return agent
}

/** Minimal context double: records what the plugin registers, exposes a controllable fiber. */
function fakeHost(options: { agents?: ReturnType<typeof fakeAgent>[]; webServerReady?: boolean; asyncInject?: boolean; sessionQuery?: unknown } = {}) {
  const sections: string[] = []
  const routes: string[] = []
  const warns: string[] = []
  /** Services provided through ctx.provide(name, value). */
  const provided = new Map<string, unknown>()
  const injected: Array<(context: unknown) => void> = []
  const listeners = new Map<string, Array<(payload: unknown) => void>>()
  const fiber: { uid: number | null } = { uid: 1 }
  /** Disposers of every `ctx.effect` body, released by `unload()` in reverse order. */
  const effects: Array<() => void> = []
  const webServer = {
    register: (route: { path: string }) => {
      // The real host rejects a second owner for a path (dsh-host-webserver).
      if (routes.includes(route.path)) throw new Error(`webserver: duplicate route "${route.path}"`)
      routes.push(route.path)
      return () => {
        const index = routes.indexOf(route.path)
        if (index !== -1) routes.splice(index, 1)
      }
    },
  }
  /** Whether the web layer has mounted yet; `webServerReady: false` models dsh 0.3's boot order. */
  let webServerReady = options.webServerReady !== false
  /** Inject callbacks still waiting on a service, released by `releaseInjected()`. */
  const queued: Array<{ names: string[]; run: (context: unknown) => void }> = []
  /** One injected child context plus the effects registered through it. */
  const makeChild = () => {
    const childEffects: Array<() => void> = []
    const build = () => ({
      get: context.get,
      effect: (body: () => unknown) => {
        const dispose = context.effect(body)
        childEffects.push(dispose)
        return dispose
      },
      inject: context.inject,
      ...(webServerReady ? { webServer } : {}),
      ...(options.sessionQuery !== undefined ? { sessionQuery: options.sessionQuery } : {}),
    })
    return { child: build, childEffects }
  }
  const context = {
    fiber,
    logger: { info: () => {}, warn: (message: string) => { warns.push(message) } },
    /** Only `webServer`, `agents` and an optional `sessionQuery` resolve; settings and Connection stay absent so every optional path degrades. */
    get: (name: string) =>
      name === 'webServer' ? (webServerReady ? webServer : undefined) : name === 'agents' ? { list: () => options.agents ?? [] } : name === 'sessionQuery' ? options.sessionQuery : undefined,
    on: (event: string, listener: (payload: unknown) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
    skills: {
      registerProvider: () => () => {},
      snapshot: async () => ({ skills: [], complete: true }),
      get: async () => undefined,
    },
    systemPrompt: {
      section: (spec: { name: string }) => {
        sections.push(spec.name)
        return () => {}
      },
    },
    ...(webServerReady ? { webServer } : {}),
    provide: (name: string, value: unknown) => {
      if (provided.has(name)) throw new Error('service already provided: ' + name)
      provided.set(name, value)
      return () => {
        if (provided.get(name) === value) provided.delete(name)
      }
    },
    effect: (body: () => unknown) => {
      const produced = body()
      const dispose = () => {
        const index = effects.indexOf(dispose)
        if (index === -1) return
        effects.splice(index, 1)
        if (typeof produced === 'function') (produced as () => void)()
      }
      effects.push(dispose)
      return dispose
    },
    /**
     * Cordis semantics: the callback runs once every named service resolves.
     * `webServer` is already provided here, so that callback fires immediately;
     * `sessionQuery` arrives later and stays queued in `injected` until a test
     * releases it. Recording every callback keeps both views inspectable.
     *
     * `asyncInject: true` models Cordis 4.1 (dsh 0.2.2-rc.5): the return value
     * is an injected Fiber whose `dispose()` releases its effects on a later
     * tick, not the synchronous disposer older hosts hand back.
     */
    inject: (names: unknown, run: (child: unknown) => void) => {
      const { child, childEffects } = makeChild()
      const waiting = (names as string[]).some((name) => name === 'webServer' && !webServerReady)
      if (waiting) queued.push({ names: names as string[], run })
      else run(child())
      ;(child as unknown as { names: string[] }).names = names as string[]
      injected.push(child)
      if (options.asyncInject === true) {
        return {
          dispose: async () => {
            await Promise.resolve()
            // Pop as we go: a disposer removes itself from the host's list,
            // not this one, so a plain read loop would never terminate.
            while (childEffects.length > 0) childEffects.pop()!()
          },
        }
      }
      return () => {}
    },
  }
  /** Mount the web layer: later `get` calls see it and its inject callbacks fire. */
  const provideWebServer = () => {
    webServerReady = true
    context.webServer = webServer as never
  }
  /** Fire the queued inject callbacks whose service just mounted, handing each its context. */
  const releaseInjected = () =>
    queued
      .splice(0)
      .filter((waiter) => waiter.names.includes('webServer'))
      .map((waiter) => () => waiter.run(makeChild().child()))
  /** Tear the fiber down: mark it inactive and release its effects newest-first, like Cordis. */
  const unload = () => {
    fiber.uid = null
    // Ask each disposer in turn — it removes itself from `effects`.
    while (effects.length > 0) effects[effects.length - 1]!()
  }
  return { context, sections, routes, fiber, injected, unload, warns, provided, provideWebServer, releaseInjected }
}

/** Poll `predicate` until it holds or `timeoutMs` elapses; true when it held. */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}

/** The session-query seam the stats wiring accepts. */
const queryStub = {
  listSessions: async () => [],
  readSession: async () => ({ events: [] }),
}

describe('plugin lifecycle (issues #19, #24)', () => {
  let home: string
  const originalHome = process.env.DSH_HOME

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-skill-hub-lifecycle-'))
    process.env.DSH_HOME = home
  })

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    // apply() kicks off fire-and-forget startup migrations that lazily create
    // and atomically write the sidecar on first store access. A fast test can
    // reach teardown while that write is still renaming into the temp home;
    // a plain rm then fails with ENOTEMPTY (seen once in CI-shaped parallel
    // runs). Give the write a tick to settle, retry ENOTEMPTY, and remove
    // once more to reap anything that landed right after the first pass.
    await new Promise((resolve) => setTimeout(resolve, 10))
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
  })

  it('mounts the announced section and route family once for an active fiber', () => {
    const host = fakeHost()
    apply(host.context as never, undefined)
    expect(host.sections).toEqual(['plugin:dsh-skill-hub'])
    expect(host.routes).toContain('/api/skill-hub/catalog')
  })

  it('replaces the route family across an asynchronous Fiber teardown (Cordis 4.1)', async () => {
    // dsh 0.2.2-rc.5 ships Cordis 4.1: ctx.inject() returns the injected fiber
    // whose dispose() releases its effects on a later tick, not the synchronous
    // disposer older hosts return. Treating that fiber as a function aborted
    // the whole plugin entry ("disposeRoutes is not a function"); mounting
    // before the teardown finishes instead trips the host's duplicate-path
    // guard, so the remount must wait for the old family to go away.
    const host = fakeHost({ asyncInject: true, sessionQuery: queryStub })
    apply(host.context as never, undefined)
    expect(host.routes).toContain('/api/skill-hub/catalog')
    const mounted = host.routes.length

    // wireStats() settles and re-enters sync(): one teardown, then one remount.
    // Wait for the remount instead of sleeping a fixed 100 ms — the async
    // teardown spans several microtask ticks, and a fixed sleep flakes under
    // load (seen once in CI-shaped parallel runs).
    const settled = await waitFor(() => host.routes.length === mounted && host.routes.includes('/api/skill-hub/catalog'), 2000)
    expect(settled).toBe(true)
    expect(host.routes).toContain('/api/skill-hub/catalog')
    expect(host.routes.length).toBe(mounted)
    expect(host.warns.some((line) => line.includes('routes teardown failed'))).toBe(false)
  })

  it('registers the route family when webServer mounts after the plugin fiber (dsh 0.3 boot order)', async () => {
    // dsh 0.3's desktop composition resolves profile plugin rows before the
    // web layer. A one-shot `ctx.get('webServer')` read "absent" there and the
    // routes never came up — every /api/skill-hub/* request then failed and
    // the settings panel rendered empty. The registration must follow the
    // service instead of sampling it once.
    const host = fakeHost({ webServerReady: false })
    apply(host.context as never, undefined)
    expect(host.routes).toEqual([])

    // The web layer mounts: Cordis fires the queued inject callbacks.
    host.provideWebServer()
    for (const run of host.releaseInjected()) run()

    expect(host.routes).toContain('/api/skill-hub/catalog')
    expect(host.routes.length).toBeGreaterThan(1)
  })

  it('drops a late stats continuation instead of syncing on an inactive context', async () => {
    const host = fakeHost()
    apply(host.context as never, undefined)
    const beforeUnload = host.sections.length

    // The session-query service arrives: wireStats() starts an async build that
    // first awaits the persisted scan checkpoint. The nested persistence probe
    // is left unmounted (the child `inject` never calls back).
    // The route registration also waits on `webServer`, which this host has —
    // only the stats seam stays queued here.
    const statsSeam = host.injected.filter((entry) => (entry as unknown as { names: string[] }).names.includes('sessionQuery'))
    expect(statsSeam).toHaveLength(1)
    statsSeam[0]!({ sessionQuery: queryStub, inject: () => {} })

    // A config rewrite (or disable) unloads the fiber while that await is in
    // flight — the exact window issue #19 aborted on.
    host.fiber.uid = null
    await new Promise((resolve) => setTimeout(resolve, 100))

    // Without the guard the continuation called sync(), which re-registered the
    // announcement on the dead context (and threw on a real host).
    expect(host.sections).toHaveLength(beforeUnload)
  })

  it('releases agent-layer provider registrations with the fiber so a profile replay can re-register (issue #24)', () => {
    const agent = fakeAgent('agent-1')
    const host = fakeHost({ agents: [agent] })
    apply(host.context as never, undefined)
    // One registration into the global layer (uncounted) and one per live agent.
    expect(agent.live).toBe(1)

    // Market self-update: the host replays the profile in-process. The old
    // fiber is disposed while the agent keeps running.
    host.unload()
    expect(agent.live).toBe(0)

    // The replaying fiber registers again. Leaking the old agent-layer entry
    // made this throw the scoped duplicate-name error, which failed the entry,
    // aborted reloadProfile and rolled the update back.
    host.fiber.uid = 2
    expect(() => apply(host.context as never, undefined)).not.toThrow()
    expect(agent.live).toBe(1)
  })

  it('loads over a registration leaked by the previous version instead of failing the entry (issue #24)', () => {
    const agent = fakeAgent('agent-1')
    // A 0.3.36 fibre registered into this layer and died without releasing it.
    const skills = agent.ctx.get('skills') as { registerProvider: (factory?: unknown) => (() => void) | undefined }
    skills.registerProvider(() => {})
    expect(agent.live).toBe(1)

    const host = fakeHost({ agents: [agent] })
    // Throwing here fails the Loader entry, which aborts reloadProfile and
    // rolls the self-update back — leaving users unable to install the fix.
    expect(() => apply(host.context as never, undefined)).not.toThrow()
    // The leaked registration is not ours to release; the layer keeps serving
    // overrides through it until the process restarts.
    expect(agent.live).toBe(1)
    expect(host.warns.some((line) => line.includes('already holds a skill-hub provider'))).toBe(true)

    // A fresh process has no leaked registration, so the layer registers anew.
    const restarted = fakeAgent('agent-1')
    apply(fakeHost({ agents: [restarted] }).context as never, undefined)
    expect(restarted.live).toBe(1)
  })

  it('provides the read-only skillHub extension service and releases it with the fiber (issue #28)', async () => {
    const host = fakeHost()
    apply(host.context as never, undefined)
    const service = host.provided.get('skillHub') as {
      version: number
      snapshot(): Promise<{ version: number; revision: number; complete: boolean; skills: unknown[] }>
      subscribe(listener: (change: unknown) => void): () => void
    }
    expect(service).toBeDefined()
    expect(service.version).toBe(1)
    const snapshot = await service.snapshot()
    expect(snapshot).toMatchObject({ version: 1, revision: 1, complete: true, skills: [] })

    // 卸载：服务撤下，不再接收订阅通知。
    host.unload()
    expect(host.provided.has('skillHub')).toBe(false)
  })
})
