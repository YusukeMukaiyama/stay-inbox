import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { env } from 'cloudflare:workers'
import worker from '../src/managed/index'
import { cfg, seed } from './fixtures'

beforeEach(async () => {
  await seed()
})
afterEach(async () => {
  await reset()
})
it('serves only static public information without authenticating or creating accounts', async () => {
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first()
  for (const path of ['/about', '/privacy']) {
    const response = await worker.fetch(new Request(cfg.APP_ORIGIN + path), cfg)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.text()
    expect(body).toContain('Stay Inbox')
    expect(body).toContain('href="/privacy"')
    expect(body).not.toContain('<script')
    expect(body).not.toContain('host@example.test')
    expect(body).not.toContain(cfg.TOKEN_KEYRING)
    expect(body).not.toContain(cfg.GOOGLE_CLIENT_SECRET)
  }
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first()).toEqual(before)
  expect((await worker.fetch(new Request(cfg.APP_ORIGIN + '/api/privacy'), cfg)).status).toBe(401)
  expect((await worker.fetch(new Request(cfg.APP_ORIGIN + '/privacy', { method: 'POST' }), cfg)).status).toBe(404)
})
it('discloses actual Google data use, external processing and retention limits', async () => {
  const body = await (await worker.fetch(new Request(cfg.APP_ORIGIN + '/privacy'), cfg)).text()
  for (const text of [
    'Managed Mail Pilot',
    '読み取り専用',
    'TypeSafe',
    'Limited Use',
    '30日',
    '180日',
    '完全匿名化は保証しません',
    'Zero Data Retention',
    '即時削除は保証しません',
  ])
    expect(body).toContain(text)
})
