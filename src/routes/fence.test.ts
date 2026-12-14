/**
 * `/api/skill-hub` 栅栏在四种宿主形态下的真实行为（issue #27）。
 *
 * 这里断言的是「谁能通过」。前三种形态用宿主自己的判据；第四种（dsh 0.3，
 * Connection 只剩下 `admit()`）栅栏会放行，此时唯一还在生效的是 POST 的写标记头。
 */
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { hostTrustFence } from '../routes.ts'

function req(host: string, origin?: string): IncomingMessage {
  return {
    method: 'GET',
    url: '/api/skill-hub/catalog',
    headers: { host, ...(origin === undefined ? {} : { origin }) },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage
}

const LOCAL = req('127.0.0.1:3080')
const FORGED = req('evil.example:3080', 'http://evil.example:3080')

describe('hostTrustFence across host generations (#27)', () => {
  it('dsh <= 0.2.2: delegates requestRejection, which rejects a forged authority', () => {
    const fence = hostTrustFence(() => ({
      requestRejection: (r: IncomingMessage) => (r.headers.host === 'evil.example:3080' ? 403 : undefined),
    } as never))
    expect(fence(LOCAL)).toBeUndefined()
    expect(fence(FORGED)).toBe(403)
  })

  it('dsh 0.2.3: uses isTrustedRequest when requestRejection is gone', () => {
    const fence = hostTrustFence(() => ({
      isTrustedRequest: (r: IncomingMessage) => r.headers.host !== 'evil.example:3080',
    } as never))
    expect(fence(LOCAL)).toBeUndefined()
    expect(fence(FORGED)).toBe(403)
  })

  it('dsh 0.3: admits and defers to the host, reporting it once', () => {
    let reports = 0
    const fence = hostTrustFence(
      () => ({ admit: () => ({ rejection: 401 }) } as never),
      undefined,
      () => { reports += 1 },
    )
    expect(fence(LOCAL)).toBeUndefined()
    expect(fence(FORGED)).toBeUndefined()
    expect(fence(LOCAL)).toBeUndefined()
    expect(reports).toBe(1)
  })

  it('no Connection service: literal loopback fence, forged authority still rejected', () => {
    const fence = hostTrustFence(() => undefined)
    expect(fence(FORGED)).toBe(403)
  })
})
