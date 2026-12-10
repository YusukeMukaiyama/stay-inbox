import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it } from 'vitest'
import worker from '../src/managed/index'
import { cfg, seed } from './fixtures'

const html = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
beforeEach(async () => {
  await seed()
})
afterEach(async () => {
  await reset()
})

it('shows a Japanese page instead of JSON when a browser lands on a failed OAuth callback', async () => {
  const response = await worker.fetch(
    new Request(cfg.APP_ORIGIN + '/auth/callback?code=synthetic', { headers: html }),
    cfg,
  )
  expect(response.status).toBe(400)
  expect(response.headers.get('content-type')).toContain('text/html')
  expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
  const body = await response.text()
  expect(body).toContain('Googleでの認証が完了しませんでした')
  expect(body).toContain('href="/"')
  expect(body).not.toContain('{"error"')
})
it('keeps status and retry-after on the page when sign-in is rate limited', async () => {
  const local = { ...cfg, AUTH_INGRESS: { limit: async () => ({ success: false }) } }
  const response = await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/login', { headers: html }), local)
  expect(response.status).toBe(429)
  expect(response.headers.get('retry-after')).toBe('60')
  expect(await response.text()).toContain('アクセスが集中しています')
})
it('keeps JSON errors for non-browser clients and for the API', async () => {
  const callback = await worker.fetch(new Request(cfg.APP_ORIGIN + '/auth/callback?code=synthetic'), cfg)
  expect(callback.status).toBe(400)
  expect(await callback.json()).toEqual({ error: 'oauth_callback_rejected' })
  const api = await worker.fetch(new Request(cfg.APP_ORIGIN + '/api/me', { headers: html }), cfg)
  expect(api.headers.get('content-type')).toContain('application/json')
})
