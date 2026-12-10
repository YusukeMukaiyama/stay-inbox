import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { cfg, ids, seed, mockProviders, faq, assessment, verifiedNotification } from './fixtures'
import { seal } from '../src/managed/crypto'
import { quota } from '../src/managed/db'
import { reserveJudgmentCall, liveScopeKey, reserveMailRead } from '../src/managed/live-review'
import { exceptionDraft } from '../src/managed/drafts'
import type { ManagedEnv } from '../src/managed/types'

beforeEach(async () => {
  await seed('auto')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

describe('AI spending requires a possible approved factual answer', () => {
  it.each(['unconfirmed facts', 'missing facts version', 'missing template value', 'no published FAQ'] as const)(
    'does not spend tokens on %s and records a deterministic review',
    async condition => {
      if (condition === 'unconfirmed facts')
        await env.DB.prepare('UPDATE properties SET facts_confirmed=0 WHERE id=?').bind(ids.property).run()
      if (condition === 'missing facts version')
        await env.DB.prepare('DELETE FROM property_versions WHERE tenant_id=? AND property_id=?')
          .bind(ids.tenant, ids.property)
          .run()
      if (condition === 'missing template value')
        await env.DB.prepare('UPDATE property_versions SET facts_cipher=? WHERE tenant_id=? AND property_id=?')
          .bind(
            await seal(cfg, `facts:${ids.tenant}:${ids.property}:1`, { wifi_ssid: 'Guest' }),
            ids.tenant,
            ids.property,
          )
          .run()
      if (condition === 'no published FAQ')
        await env.DB.prepare('DELETE FROM faq_versions WHERE tenant_id=? AND property_id=?')
          .bind(ids.tenant, ids.property)
          .run()
      const providers = mockProviders({ historyMessage: true })
      expect(await env.MAILBOX.getByName(ids.connection).sync(ids.connection)).toEqual({ ok: true })
      expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
      expect(providers.sends).toHaveLength(0)
      expect(
        await env.DB.prepare('SELECT status,decision_json FROM inbox WHERE tenant_id=?').bind(ids.tenant).first(),
      ).toEqual({ status: 'review', decision_json: null })
      expect(
        await env.DB.prepare("SELECT actor_id FROM audit_events WHERE tenant_id=? AND event='decision'")
          .bind(ids.tenant)
          .first(),
      ).toEqual({ actor_id: 'system:rules' })
      expect(
        (
          await env.DB.prepare(
            "SELECT * FROM usage WHERE tenant_id=? AND metric IN ('jev_calls','ai_input_chars','draft_calls')",
          )
            .bind(ids.tenant)
            .all()
        ).results,
      ).toHaveLength(0)
    },
  )
  it('counts routing and safety calls separately and budgets both complete prompts', async () => {
    const providers = mockProviders({ historyMessage: true, classification: { risks: { needs_human: 0.8 } } })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    const calls = providers.requests.filter(r => r.url.includes('typesafe'))
    expect(calls).toHaveLength(2)
    const usage = await env.DB.prepare(
      "SELECT metric,value FROM usage WHERE tenant_id=? AND metric IN ('jev_calls','ai_input_chars') ORDER BY metric",
    )
      .bind(ids.tenant)
      .all()
    expect(usage.results).toEqual([
      { metric: 'ai_input_chars', value: calls.reduce((n, c) => n + c.body.length, 0) },
      { metric: 'jev_calls', value: 2 },
    ])
  })
  it('reviews without a safety verdict when only the routing call fits the remaining quota', async () => {
    await quota(cfg, ids.tenant, 'jev_calls', 200, 199)
    const providers = mockProviders({ historyMessage: true, classification: { risks: { needs_human: 0.8 } } })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(1)
    expect(providers.sends).toHaveLength(0)
    expect(
      await env.DB.prepare('SELECT reason,decision_json FROM inbox WHERE tenant_id=?').bind(ids.tenant).first(),
    ).toEqual({
      reason: 'ai_quota_exhausted',
      decision_json: JSON.stringify({ jevFailure: 'ai_quota_exhausted:daily_calls' }),
    })
    expect(
      await env.DB.prepare("SELECT value FROM usage WHERE tenant_id=? AND metric='jev_calls'").bind(ids.tenant).first(),
    ).toEqual({ value: 200 })
    expect(
      await env.DB.prepare("SELECT value FROM usage WHERE tenant_id=? AND metric='ai_input_chars'")
        .bind(ids.tenant)
        .first(),
    ).toEqual({ value: providers.requests.find(r => r.url.includes('typesafe'))!.body.length })
  })
  it('rejects a request before I/O when repeated instructions would exceed the input budget', async () => {
    await quota(cfg, ids.tenant, 'ai_input_chars', 2_000_000, 2_000_000 - 100)
    const providers = mockProviders({ historyMessage: true })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(providers.sends).toHaveLength(0)
  })
  it('does not reserve generation usage when approved source values are unavailable', async () => {
    const run = vi.fn(),
      local = { ...cfg, EXCEPTION_DRAFTS_ENABLED: 'true', AI: { run } as unknown as Ai } satisfies ManagedEnv
    expect(await exceptionDraft(local, ids.tenant, 'wifi setup', assessment(), [faq], {})).toBe('')
    expect(run).not.toHaveBeenCalled()
    expect(
      await env.DB.prepare("SELECT value FROM usage WHERE tenant_id=? AND metric='draft_calls'")
        .bind(ids.tenant)
        .first(),
    ).toBeNull()
  })
  it('does not call AI just because the provider listing footer mentions beds', async () => {
    await env.DB.prepare(
      'INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,?,?,?,?,?,0,?,?)',
    )
      .bind(
        ids.tenant,
        ids.property,
        'beds',
        'en',
        'amenities',
        JSON.stringify(['bed sizes']),
        'Beds: approved configuration',
        ids.user,
        Date.now(),
      )
      .run()
    const html = verifiedNotification('Does the TV support streaming?', 'Bed sizes: four beds')
    const providers = mockProviders({ historyMessage: true, html })
    await env.MAILBOX.getByName(ids.connection).sync(ids.connection)
    expect(providers.requests.filter(r => r.url.includes('typesafe'))).toHaveLength(0)
    expect(providers.sends).toHaveLength(0)
    expect(await env.DB.prepare('SELECT reason FROM inbox').first()).toEqual({ reason: 'faq_unmatched' })
  })
})

describe('combined daily and intake budgets', () => {
  const scope = () => {
    const now = Math.floor(Date.now() / 1000)
    return {
      tenantId: ids.tenant,
      connectionId: ids.connection,
      emailHash: 'test',
      labelId: 'INBOX',
      after: now - 60,
      before: now + 60,
      maxMessages: 1,
      maxJevCalls: 5,
      maxNotifications: 1,
      beta: { runId: 'run', paused: false },
    }
  }
  it.each([
    ['jev_calls', 200, 'daily_calls'],
    ['ai_input_chars', 2000000, 'daily_chars'],
  ] as const)('preserves the other counters when %s is exhausted', async (metric, limit, reason) => {
    const live = scope()
    await quota(cfg, ids.tenant, metric, limit, limit)
    expect(await reserveJudgmentCall(cfg, ids.tenant, 100, live)).toBe(reason)
    expect((await env.DB.prepare('SELECT metric,value FROM usage').all()).results).toEqual([{ metric, value: limit }])
    expect(await env.DB.prepare('SELECT * FROM live_review_budgets').first()).toBeNull()
  })
  it('charges all applicable quotas for just one contender at the last available slot', async () => {
    const live = scope()
    await quota(cfg, ids.tenant, 'jev_calls', 200, 199)
    const results = await Promise.all(Array.from({ length: 5 }, () => reserveJudgmentCall(cfg, ids.tenant, 123, live)))
    expect(results.filter(r => r === null)).toHaveLength(1)
    expect(results.filter(r => r === 'daily_calls')).toHaveLength(4)
    expect((await env.DB.prepare('SELECT metric,value FROM usage ORDER BY metric').all()).results).toEqual([
      { metric: 'ai_input_chars', value: 123 },
      { metric: 'jev_calls', value: 200 },
    ])
    expect(await env.DB.prepare('SELECT * FROM live_review_budgets').first()).toEqual({
      scope_hash: await liveScopeKey(live),
      metric: 'jev',
      value: 1,
    })
  })
  it('uses a daily mail slot only when the intake admits a raw read', async () => {
    const live = scope()
    await reserveMailRead(cfg, ids.tenant, live)
    await expect(reserveMailRead(cfg, ids.tenant, live)).rejects.toThrow('live_review_limit_reached')
    expect(await env.DB.prepare("SELECT value FROM usage WHERE metric='messages'").first()).toEqual({ value: 1 })
    expect(await env.DB.prepare("SELECT value FROM live_review_budgets WHERE metric='reads'").first()).toEqual({
      value: 1,
    })
  })
})
