/**
 * The /api/skill-hub route family: full catalog (enabled skills from the
 * official registry + hub-disabled skills + discovery diagnostics), skill
 * detail, enable/disable toggle, new-skill scaffold, user groups (tags +
 * origin collections), and upstream source tracking (check/sync/follow
 * upstream deletion into a restorable trash). Every route carries the host's
 * own `/api` trust fence (loopback, the listener's bind address, each
 * `--trusted-host` authority, then the browser session) — these endpoints
 * rename files under the user's skill roots, so they must never be laxer than
 * the GUI around them (issue #17).
 *
 * 按域拆分后的聚合入口：各域 handler 在 ./routes/<domain>.ts，共享围栏在
 * ./routes/helpers.ts，节流/任务状态在 ./routes/route-state.ts。
 * 老 `from './routes.ts'`（makeRoutes + SkillHubRouteDeps）保持可用。
 */

import type { IncomingMessage } from 'node:http'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { SKILL_HUB_API_ROOT } from './protocol.ts'
import { createRoute, writeError, type SkillHubRouteDeps } from './routes/helpers.ts'
import { loopbackOnlyFence, type RouteFence } from './routes/http.ts'
import { catalogRoutes } from './routes/catalog.ts'
import { configRoutes } from './routes/config.ts'
import { marketRoutes } from './routes/market.ts'
import { repoImportRoutes } from './routes/repo-import.ts'
import { groupRoutes } from './routes/groups.ts'
import { sourceRoutes } from './routes/sources.ts'
import { foreignRoutes } from './routes/foreign.ts'
import { zipImportRoutes } from './routes/zip-import.ts'

export type { SkillHubRouteDeps, SkillLookupLike } from './routes/helpers.ts'
export type { RouteFence } from './routes/http.ts'

/**
 * The trusting half of a Connection handle, probed at runtime.
 *
 * `HostConnectionHandle` is a compile-time view of whichever dsh release the
 * build resolved, and the host/Origin check it exposes has been renamed twice
 * (issue #27):
 *
 *  - dsh < 0.2.3 — `requestRejection()`: Host/Origin check plus browser
 *    session, the full `/api` fence (public in the type);
 *  - dsh 0.2.3 and 0.3 — `isTrustedRequest()`: the Host/Origin check only (a
 *    private implementation member, so it is *not* in the published type);
 *  - dsh 0.3 — `admit()` alone, which also requires a registered credential
 *    provider (dsh 0.3 dropped the shipped browser-session owner), so calling
 *    it here would turn every panel request into a 401.
 *
 * On 0.3 the webserver authorizes each named route itself
 * (`webserver/authorize` → Host/Origin → credential policy) before the handler
 * runs, so a handler-level re-check can only be stricter than the GUI around
 * it — it must never be the thing that closes the panel.
 */
interface TrustCapableConnection {
  requestRejection?: (request: IncomingMessage) => number | undefined
  isTrustedRequest?: (request: IncomingMessage) => boolean
}

/** The probing view of whatever `ctx.connection` resolved to. */
function trustCapable(connection: HostConnectionHandle): TrustCapableConnection {
  return connection as unknown as TrustCapableConnection
}

/**
 * Build the family's trust fence from the host's `/api` model.
 *
 * The host's own entry point is used whenever this release still publishes one
 * (`requestRejection`, then `isTrustedRequest` — see
 * {@link TrustCapableConnection}); with no Connection service at all (a
 * webserver-only composition, or a unit test) the literal-loopback check stands
 * in, so the fallback is the old behaviour rather than an open route family.
 * On a release that publishes neither — dsh 0.3, whose webserver authorizes
 * named routes before dispatch — the fence steps aside and says so once.
 *
 * The service is read **per request**, not once at mount: plugins start in
 * composition order, so a one-shot read at `apply()` time would latch the
 * fallback whenever this plugin happens to come up before Connection. A
 * persistent absence is almost certainly an upstream composition change rather
 * than a transient startup order, so the first miss fires `onMissing` once —
 * without that signal the fallback would silently reproduce issue #17 after
 * any future upstream rename of the service.
 *
 * The write half of the protection is independent of this fence: POST routes
 * still require the panel's `x-dsh-skill-hub-write` marker (unforgeable
 * cross-site, see `createRoute`).
 * @param read - resolves `ctx.connection`, or `undefined` when absent.
 * @param onMissing - called once, the first time the service reads absent.
 * @param onUpstreamFence - called once, the first time the service publishes no
 *   trust entry point; the host's route authorization is the only fence then.
 * @returns the fence every route in this family runs first.
 */
export function hostTrustFence(
  read: () => HostConnectionHandle | undefined,
  onMissing?: () => void,
  onUpstreamFence?: () => void,
): RouteFence {
  let missingReported = false
  let upstreamReported = false
  const report = (missing: boolean): void => {
    if (missing) {
      if (missingReported) return
      missingReported = true
      onMissing?.()
      return
    }
    if (upstreamReported) return
    upstreamReported = true
    onUpstreamFence?.()
  }
  return (request) => {
    const connection = read()
    if (connection === undefined) {
      report(true)
      return loopbackOnlyFence(request)
    }
    const trust = trustCapable(connection)
    try {
      // Older releases (0.2.2 and earlier): Host/Origin plus browser session.
      if (typeof trust.requestRejection === 'function') return trust.requestRejection(request)
      // 0.2.3 - 0.3: the Host/Origin half only; credentials are the host's job.
      if (typeof trust.isTrustedRequest === 'function') return trust.isTrustedRequest(request) ? undefined : 403
      // Neither: the host fences this route family itself before dispatch
      // (dsh 0.3 authorizes every named route). Rejecting everything here
      // would be a second, stricter trust model — exactly issue #17.
      report(false)
      return undefined
    } catch {
      // Fail closed: a fence that throws must never open file-mutating routes.
      return 403
    }
  }
}

/**
 * Build every /api/skill-hub route.
 * @param deps - skill registry view + sidecar store + trust fence.
 * @returns the exact-path routes plus the family's 404 catch-all.
 */
export function makeRoutes(deps: SkillHubRouteDeps): WebRoute[] {
  // 各域返回裸 spec，统一在这里包上请求围栏（信任栅栏 → 方法 → 总开关
  // → JSON 体 → 统一错误映射），新路由不会漏掉围栏。
  const specs = [
    ...catalogRoutes(deps),
    ...configRoutes(deps),
    ...marketRoutes(deps),
    ...repoImportRoutes(deps),
    ...groupRoutes(deps),
    ...sourceRoutes(deps),
    ...foreignRoutes(deps),
    ...zipImportRoutes(deps),
  ]
  return [
    ...specs.map((spec) => createRoute(deps, spec)),
    // 兜底：本族的未知路径。插件只注册精确路径，未命中的请求会落到宿主的
    // SPA fallback，那里对 /api/* 统一回 401，排查时极易被误判成鉴权/令牌
    // 问题，而真实原因是路径写错。这个 prefix 路由把整族纳入命名路由表，
    // 于是未知路径在宿主侧变成「已命中」→ 由我们回一个写明路径的 404。
    // 匹配顺序保证安全：宿主先查精确表、再按最长前缀命中，本路由不可能
    // 抢走任何已注册的精确路由。
    createRoute(deps, {
      kind: 'prefix',
      path: SKILL_HUB_API_ROOT,
      methods: ['GET', 'POST'],
      skipGate: true,
      // 不写盘，且它的价值就是「告诉你路径写错了」：被缺头拦成 403 会把
      // 拼写问题误导成鉴权问题，正是这条兜底要消除的误判。
      skipCsrf: true,
      handler: async ({ res, url }) => {
        writeError(res, 404, 'unknown skill-hub route: ' + url.pathname)
      },
    }),
  ]
}
