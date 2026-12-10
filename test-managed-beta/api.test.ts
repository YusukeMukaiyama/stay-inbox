import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { ids, seed, req, mockProviders, cfg, verifiedNotification } from '../test-managed-worker/fixtures'
import { runtimeScope } from '../src/managed/beta-mailbox'
import { connection } from '../src/managed/db'
import { liveScopeKey } from '../src/managed/live-review'
const path = '/api/beta/mailboxes/' + ids.connection
beforeEach(async () => {
  await seed('draft_only')
  await env.DB.prepare("UPDATE properties SET external_listing_id='123' WHERE id=?").bind(ids.property).run()
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
it('uses deployed beta bindings through owner API, real RPC, durable settings and pause/resume', async () => {
  const p = mockProviders(),
    start = {
      action: 'start',
      expectedRevision: 0,
      days: 7,
      maxMessages: 30,
      maxJevCalls: 120,
      maxNotifications: 70,
      consent: true,
    }
  expect((await req(path, 'POST', start, true)).status).toBe(403)
  expect((await req(path, 'POST', start, false, false)).status).toBe(403)
  expect((await req(path, 'POST', start)).status).toBe(200)
  const c = await connection(cfg, ids.connection),
    key = await liveScopeKey((await runtimeScope(cfg, c))!)
  expect((await req(path, 'POST', { action: 'pause', expectedRevision: 1 })).status).toBe(200)
  expect(await env.MAILBOX.getByName(ids.connection).sync(ids.connection)).toEqual({ ok: true })
  expect(p.requests).toEqual([])
  expect((await req(path, 'POST', { action: 'resume', expectedRevision: 2 })).status).toBe(200)
  expect(await liveScopeKey((await runtimeScope(cfg, c))!)).toBe(key)
  const status = (await (await req('/api/beta/mailboxes')).json()) as {
    enabled: boolean
    revision: number
    active: boolean
  }[]
  expect(status).toMatchObject([{ enabled: true, revision: 3, active: true }])
})
it('connects the real inbox API and LINE preview to a stored semantic draft with no outgoing mail or LINE', async () => {
  expect(
    (
      await req(path, 'POST', {
        action: 'start',
        expectedRevision: 0,
        days: 7,
        maxMessages: 30,
        maxJevCalls: 120,
        maxNotifications: 70,
        consent: true,
      })
    ).status,
  ).toBe(200)
  const p = mockProviders({
      historyMessage: true,
      html: verifiedNotification('GuestName asks: What is the Wi-Fi password? https://example.test/private'),
    }),
    original = p.mock.getMockImplementation()!,
    wires: string[] = []
  p.mock.mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url)
    if (url.origin === 'https://api.typesafe.ai') {
      const wire = typeof init?.body === 'string' ? init.body : await new Request(input, init).text()
      wires.push(wire)
      const request = JSON.parse(wire) as { questions: Record<string, { criteria: Record<string, string> }> }
      return Response.json({
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.entries(request.questions).map(([id, q]) => {
            const choice =
              id === 'reply_language'
                ? 'en'
                : id === 'request_scope' || id === 'resolved_scope'
                  ? 'information'
                  : id === 'injection'
                    ? 'absent'
                    : id.startsWith('source_')
                      ? 'answers'
                      : id === 'complete'
                        ? 'complete'
                        : id === 'faithful'
                          ? 'supported'
                          : id === 'applicability'
                            ? 'match'
                            : 'covered'
            return [
              id,
              {
                type: 'choice',
                choice,
                confidence: 1,
                probabilities: Object.fromEntries(Object.keys(q.criteria).map(k => [k, k === choice ? 1 : 0])),
              },
            ]
          }),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    }
    const response = await original(input, init)
    if (url.pathname.endsWith('/messages/gmail-message')) {
      const row = (await response.json()) as Record<string, unknown>
      return Response.json({ ...row, internalDate: String(Date.now()) })
    }
    return response
  })
  expect(await env.MAILBOX.getByName(ids.connection).sync(ids.connection)).toEqual({ ok: true })
  const items = (await (await req('/api/inbox')).json()) as {
    id: string
    status: string
    content: { draft: string }
    evidence: { current: boolean }
  }[]
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({
    status: 'draft_only',
    content: { draft: 'Wi-Fi: Guest / private-password' },
    evidence: { current: true },
  })
  expect(wires).toHaveLength(2)
  for (const wire of wires) expect(wire).not.toMatch(/GuestName|example\.test\/private|private-password/)
  const preview = (await (await req('/api/inbox/' + items[0].id + '/line-preview')).json()) as {
    lineEnabled: boolean
    sendPerformed: boolean
    heading: string[]
  }
  expect(preview).toMatchObject({ lineEnabled: false, sendPerformed: false })
  expect(preview.heading.join(' ')).toContain('返信案ができました')
  expect(p.sends).toEqual([])
  expect(p.requests.some(r => r.url.includes('api.line.me'))).toBe(false)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM line_outbox').first('n')).toBe(0)
})
