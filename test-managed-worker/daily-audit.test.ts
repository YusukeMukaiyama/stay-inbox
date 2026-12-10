import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { ids, seed, seedInbox, betaEnv, verifiedNotification, mockProviders } from './fixtures'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { auditTenant, auditDay, enqueueDailyAudits } from '../src/managed/daily-audit'
import { dailyAuditList, dailyAuditDetail, updateAuditFinding, dailyAuditMail } from '../src/managed/daily-audit-store'
import {
  flushLineReports,
  inquiryLineReportStatements,
  lineReportAttemptStatements,
  lineReportResultStatements,
} from '../src/managed/line-delivery-reports'
import { open, seal, inboxAad } from '../src/managed/crypto'
import { faqs, inbox, property } from '../src/managed/db'
import { assessNotificationIntent } from '../src/managed/notification-intent'
import { assessSemanticFaq } from '../src/managed/semantic-faq'
import { prepareInquiryNotification } from '../src/managed/line-notifications'
import worker from '../src/managed/index'
import { ContentSchema, FactsSchema, type ManagedEnv, type Auth } from '../src/managed/types'
let local: ManagedEnv, auth: Auth, now: number
const mail = vi.fn(async (_message: unknown) => ({ messageId: 'synthetic-mail-id' }))
const model = vi.fn(async (..._args: unknown[]) => ({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ findings: [] }) } }],
}))
beforeEach(async () => {
  now = Date.parse('2026-10-30T00:00:01Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  auth = await seed('draft_only')
  mail.mockReset().mockResolvedValue({ messageId: 'synthetic-mail-id' })
  model
    .mockReset()
    .mockResolvedValue({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ findings: [] }) } }] })
  local = {
    ...(await betaEnv()),
    DAILY_AUDIT_ENABLED: 'true',
    DAILY_AUDIT_START_AT: new Date(now - 86400000).toISOString(),
    LINE_AUDIT_EMAIL: 'owner@example.test',
    NOTIFICATION_EMAIL_FROM: 'notify@verified.example.test',
    NOTIFICATION_EMAIL_RECIPIENTS: JSON.stringify(['owner@example.test']),
    NOTIFICATION_EMAIL: { send: mail },
    AI: { run: model as unknown as NonNullable<ManagedEnv['AI']>['run'] },
  }
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
async function source(
  state: 'accepted' | 'failed' | 'unknown' = 'accepted',
  sourceId = crypto.randomUUID(),
  text = 'Please log out of Netflix for us.',
  lineText = '参考回答（アルファ）・要確認\n確認すること：Netflixのログアウトを実行したか\n参考文：ログアウトしました。',
  recipient?: string,
) {
  let row = await env.DB.prepare('SELECT id FROM inbox').first<{ id: string }>()
  if (!row) {
    const parsed = parseAirbnbEmail({ html: verifiedNotification(text) }, { strict: true })
    const body = parsed.contextText!
    await seedInbox('review', ids.item, 'gmail-message', now, {
      body,
      structure: structureNotification(body.split('\n'), parsed.warnings),
      draft: '',
      draftSource: 'none',
      preparedDraft: 'Wi-Fi: Guest / private-password',
    })
    row = { id: ids.item }
  }
  const kind = recipient ? 'routed' : 'legacy'
  if (recipient)
    await env.DB.batch([
      env.DB.prepare(
        'INSERT OR IGNORE INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled) VALUES(?,?,?,0,1)',
      ).bind(recipient, ids.tenant, 'profile'),
      env.DB.prepare(
        "INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,route_hash,state,created_at,expires_at) VALUES(?,?,?,'line',?,?,?,?)",
      ).bind(sourceId, ids.tenant, recipient, recipient, state, now, now + 600000),
    ])
  const messages = [{ type: 'text', text: lineText }]
  await env.DB.batch(await lineReportAttemptStatements(local, ids.tenant, kind, sourceId, [row.id], messages))
  await env.DB.batch(
    await lineReportResultStatements(
      local,
      ids.tenant,
      kind,
      sourceId,
      state,
      state === 'accepted' ? 'provider_accepted' : 'provider_failed',
    ),
  )
  now += 1000
  return (await env.DB.prepare('SELECT id FROM line_delivery_reports WHERE source_id=?')
    .bind(sourceId)
    .first<{ id: string }>())!.id
}
async function list() {
  return dailyAuditList(local, auth)
}
async function jsonApi(path: string, method = 'GET', body?: unknown, viewer = false, csrf = true) {
  return worker.fetch(
    new Request(local.APP_ORIGIN + path, {
      method,
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: local.APP_ORIGIN,
        'content-type': 'application/json',
        ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
  )
}
it('uses 09:00 JST boundaries and keeps a pre-09:00 bootstrap separate from the next daily slot', () => {
  expect(auditDay(Date.parse('2026-10-30T08:59:59+09:00'))).toBe('2026-10-29')
  expect(auditDay(Date.parse('2026-10-30T09:00:00+09:00'))).toBe('2026-10-30')
})
it('saves a zero-sample report without calling AI, emailing or claiming content quality', async () => {
  await auditTenant(local, ids.tenant)
  const data = await list()
  expect(data.runs[0].status).toBe('no_data')
  expect(data.runs[0].report?.summaryJa).toContain('品質良好とは判定していません')
  expect(model).not.toHaveBeenCalled()
  expect(mail).not.toHaveBeenCalled()
})
it('measures the first accepted LINE attempt per inquiry across recipients and audit windows', async () => {
  const cutoff = now + 600000
  const due = cutoff - 300000
  const slow = ids.item
  const onMinute = crypto.randomUUID()
  const rejected = crypto.randomUUID()
  for (const id of [slow, onMinute, rejected]) {
    await seedInbox('review', id, id)
    await env.DB.prepare(
      'INSERT INTO notification_events(id,tenant_id,source_hash,not_before,urgent,created_at,expires_at) VALUES(?,?,?,?,0,?,?)',
    )
      .bind(id, ids.tenant, 'source', due, now, cutoff + 600000)
      .run()
  }
  for (const [recipient, id, state, attemptedAt] of [
    ['first-slow', slow, 'accepted', due + 180000],
    ['second-slow', slow, 'accepted', cutoff + 61000],
    ['one-minute', onMinute, 'accepted', due + 60000],
    ['not-accepted', rejected, 'failed', due + 300000 - 1],
  ] as const) {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled) VALUES(?,?,?,0,1)',
      ).bind(recipient, ids.tenant, 'profile'),
      env.DB.prepare(
        "INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,route_hash,state,first_attempt_at,created_at,expires_at) VALUES(?,?,?,'line',?,?,?,?,?)",
      ).bind(recipient, ids.tenant, recipient, recipient, state, attemptedAt, now, cutoff + 600000),
      env.DB.prepare('INSERT INTO notification_deliveries(event_id,recipient_id,batch_id) VALUES(?,?,?)').bind(
        id,
        recipient,
        recipient,
      ),
    ])
  }
  now = cutoff
  await auditTenant(local, ids.tenant)
  const first = (await list()).runs[0].report
  expect(first?.counts.lineScheduleTiming).toEqual({ measured: 2, overMinute: 1, longestMs: 180000 })
  expect(first?.summaryJa).toContain('最長180秒')

  now += 86400000
  await auditTenant(local, ids.tenant)
  const [next] = (await list()).runs
  expect(next.windowStart).toBe(cutoff)
  expect(next.report?.counts.lineScheduleTiming).toEqual({ measured: 0, overMinute: 0, longestMs: null })
  expect(model).not.toHaveBeenCalled()
  expect(mail).not.toHaveBeenCalled()
})
it('audits a saved LINE snapshot with minimized input and never writes guest, FAQ or delivery state', async () => {
  await source()
  const counts = await Promise.all(
    ['inbox', 'faq_versions', 'notification_events', 'line_outbox'].map(t =>
      env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first(),
    ),
  )
  const item = await inbox(local, ids.tenant, ids.item)
  await auditTenant(local, ids.tenant)
  expect(model).toHaveBeenCalledTimes(1)
  const request = JSON.stringify(model.mock.calls[0])
  expect(request).toContain('Netflix')
  expect(request).not.toContain('private-password')
  expect(request).not.toContain('GuestName')
  expect((await list()).runs[0]).toMatchObject({ status: 'complete', mailState: 'not_needed' })
  expect((await inbox(local, ids.tenant, ids.item)).content_cipher).toBe(item.content_cipher)
  expect(
    await Promise.all(
      ['inbox', 'faq_versions', 'notification_events', 'line_outbox'].map(t =>
        env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first(),
      ),
    ),
  ).toEqual(counts)
  expect(mail).not.toHaveBeenCalled()
})
it('coalesces concurrent and repeated invocations into one daily model call', async () => {
  await source()
  await Promise.all([auditTenant(local, ids.tenant), auditTenant(local, ids.tenant)])
  await auditTenant(local, ids.tenant)
  expect(model).toHaveBeenCalledTimes(1)
  expect((await list()).runs).toHaveLength(1)
})
it('stores concrete, source-grounded findings and reports a new issue once', async () => {
  await source()
  model.mockResolvedValue({
    choices: [
      {
        finish_reason: 'stop',
        message: {
          content: JSON.stringify({
            findings: [
              {
                caseId: 'c1',
                category: 'missing_confirmation',
                severity: 'medium',
                titleJa: '実行済みの確認が必要です',
                guestQuote: 'Please log out of Netflix for us.',
                lineQuote: 'ログアウトしました。',
                causeJa: '実行前に完了形の文が使われる可能性があります。',
                suggestedActionJa: '確認事項と完了形の本文の対応を確認してください。',
              },
            ],
          }),
        },
      },
    ],
  })
  await auditTenant(local, ids.tenant)
  const result = await list()
  expect(result.findings[0].details).toMatchObject({
    causeJa: expect.stringContaining('可能性'),
    files: expect.arrayContaining(['src/managed/reference-reply.ts']),
  })
  expect(mail).toHaveBeenCalledTimes(1)
  expect(mail.mock.calls[0][0]).toMatchObject({
    to: 'owner@example.test',
    subject: expect.stringContaining('日次監査'),
    text: expect.stringContaining('実行済みの確認が必要です'),
  })
  expect((mail.mock.calls[0][0] as { text: string }).text).not.toContain('Please log out of Netflix for us.')
  await auditTenant(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
})
it('groups identical accepted cards across hosts while preserving distinct cards and route-specific failures', async () => {
  for (const recipient of ['host-a', 'host-b'])
    await source('accepted', undefined, undefined, '空欄【回答】を確認してください。', recipient)
  await source('accepted', undefined, undefined, '別内容のカードです。', 'host-c')
  await source('failed', undefined, undefined, '空欄【回答】を確認してください。', 'host-d')
  model.mockImplementation(async (_id, raw) => {
    const { messages } = raw as { messages: { content: string }[] }
    const { cases } = JSON.parse(messages[1].content)
    expect(cases).toHaveLength(2)
    expect(cases.map((c: { lineText: string }) => c.lineText)).toEqual([
      '空欄【回答】を確認してください。',
      '別内容のカードです。',
    ])
    expect(cases.every((c: object) => !('sourceRef' in c) && !('inboxIds' in c))).toBe(true)
    const findings = cases.map((c: { id: string; lineText: string }) => ({
      caseId: c.id,
      category: 'missing_confirmation',
      severity: 'medium',
      titleJa: '確認事項を照合してください',
      guestQuote: '',
      lineQuote: c.lineText,
      causeJa: '確認が必要です。',
      suggestedActionJa: '保存記録を照合してください。',
    }))
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ findings }) } }] }
  })
  await auditTenant(local, ids.tenant)
  const result = await list()
  expect(result.runs[0].report?.counts).toMatchObject({
    records: 4,
    inquiries: 1,
    accepted: 3,
    failed: 1,
    sampled: 2,
    sampledAcceptedReports: 3,
    newFindings: 3,
  })
  expect(result.findings.map(f => f.category).sort()).toEqual([
    'line_not_sent',
    'missing_confirmation',
    'missing_confirmation',
  ])
  expect(result.findings.find(f => f.details?.evidenceJa.includes('空欄'))?.details?.evidenceJa).toContain(
    '受付記録 2件（識別できた宛先 2件）',
  )
  expect(model).toHaveBeenCalledTimes(1)
})

it('does not turn invented quotes or case IDs into accepted findings', async () => {
  await source()
  model.mockResolvedValue({
    choices: [
      {
        finish_reason: 'stop',
        message: {
          content: JSON.stringify({
            findings: [
              {
                caseId: 'other-case',
                category: 'answer_mismatch',
                severity: 'high',
                titleJa: '架空の指摘',
                guestQuote: 'not in source',
                lineQuote: '',
                causeJa: '架空',
                suggestedActionJa: '架空',
              },
            ],
          }),
        },
      },
    ],
  })
  await auditTenant(local, ids.tenant)
  expect((await list()).runs[0].status).toBe('partial')
  expect((await list()).findings.map(f => f.category)).toEqual(['audit_incomplete'])
})
it('records unavailable AI as unverified, reports its first failure and keeps deterministic delivery findings', async () => {
  await source('failed')
  await source('accepted')
  model.mockRejectedValue(Error('synthetic unavailable'))
  await auditTenant(local, ids.tenant)
  const data = await list()
  expect(data.runs[0].report?.aiStatus).toBe('failed')
  expect(data.findings.map(f => f.category)).toEqual(expect.arrayContaining(['line_not_sent', 'audit_incomplete']))
  expect(mail).toHaveBeenCalledTimes(1)
})
it('keeps human triage status and does not mail unchanged unresolved evidence the next day', async () => {
  const ref = await source('failed')
  await auditTenant(local, ids.tenant)
  const finding = (await list()).findings[0]
  await updateAuditFinding(local, auth, finding.id, {
    expectedRevision: 1,
    status: 'acknowledged',
    noteJa: '他のAIで調査中',
  })
  now += 86400000
  await env.DB.prepare('UPDATE line_delivery_reports SET updated_at=? WHERE id=?')
    .bind(now - 1, ref)
    .run()
  await auditTenant(local, ids.tenant)
  expect((await list()).findings[0]).toMatchObject({ status: 'acknowledged', revision: 2 })
  expect(mail).toHaveBeenCalledTimes(1)
})
it('retries failed report email without rerunning analysis or changing LINE delivery records', async () => {
  await source('failed')
  mail.mockRejectedValueOnce(Error('synthetic offline'))
  await auditTenant(local, ids.tenant)
  expect((await list()).runs[0].mailState).toBe('pending')
  now += 61000
  await dailyAuditMail(local, ids.tenant)
  expect((await list()).runs[0].mailState).toBe('sent')
  expect(model).not.toHaveBeenCalled()
  expect(mail).toHaveBeenCalledTimes(2)
})
it('requires owner/reviewer access, enforces tenant boundaries and CSRF and rejects stale triage writes', async () => {
  await source('failed')
  await auditTenant(local, ids.tenant)
  const data = await list(),
    f = data.findings[0]
  expect((await jsonApi('/api/daily-audits', 'GET', undefined, true)).status).toBe(403)
  await expect(dailyAuditDetail(local, { ...auth, tenantId: ids.other }, data.runs[0].id)).rejects.toThrow()
  const body = { expectedRevision: 1, status: 'resolved', noteJa: '確認済み' }
  expect((await jsonApi('/api/daily-audit-findings/' + f.id, 'PUT', body, false, false)).status).toBe(403)
  expect((await jsonApi('/api/daily-audit-findings/' + f.id, 'PUT', body)).status).toBe(200)
  expect((await jsonApi('/api/daily-audit-findings/' + f.id, 'PUT', body)).status).toBe(409)
})
it('does not leak a report when the recipient has lost tenant access', async () => {
  await source('failed')
  mail.mockRejectedValueOnce(Error('offline'))
  await auditTenant(local, ids.tenant)
  await env.DB.prepare('DELETE FROM memberships WHERE tenant_id=? AND user_id=?').bind(ids.tenant, ids.user).run()
  now += 61000
  await dailyAuditMail(local, ids.tenant)
  expect(mail).toHaveBeenCalledTimes(1)
  expect((await env.DB.prepare('SELECT mail_state FROM daily_audit_runs').first())?.mail_state).toBe('cancelled')
})
it('disables the job without AI or writes when its feature flag is off', async () => {
  local.DAILY_AUDIT_ENABLED = 'false'
  await auditTenant(local, ids.tenant)
  expect((await list()).runs).toEqual([])
  expect(model).not.toHaveBeenCalled()
  expect(mail).not.toHaveBeenCalled()
})
it('daily scheduling only enqueues dedicated audit jobs and never invokes Gmail sync directly', async () => {
  const send = vi.fn(async (_job: unknown) => {})
  await enqueueDailyAudits({ ...local, JOBS: { send } as unknown as ManagedEnv['JOBS'] })
  expect(send).toHaveBeenCalledWith({ connectionId: ids.connection, kind: 'daily_audit' })
  expect(send.mock.calls.every(c => (c[0] as { kind: string }).kind === 'daily_audit')).toBe(true)
})
it('retains the prior report finding references after the same evidence is observed again', async () => {
  const ref = await source('failed')
  await auditTenant(local, ids.tenant)
  const old = (await list()).runs[0].id
  now += 86400000
  await env.DB.prepare('UPDATE line_delivery_reports SET updated_at=? WHERE id=?')
    .bind(now - 1, ref)
    .run()
  await auditTenant(local, ids.tenant)
  expect((await dailyAuditDetail(local, auth, old)).findings).toHaveLength(1)
  expect(mail).toHaveBeenCalledTimes(1)
})
it('hides recovered LINE findings from the work list and retains their review history', async () => {
  const acceptedRef = await source('failed')
  const coveredRef = await source('failed')
  const uncertainRef = await source('failed')
  const missingRef = await source('failed')
  await auditTenant(local, ids.tenant)
  const original = await list()
  const findings = await env.DB.prepare(
    "SELECT id,source_ref FROM daily_audit_findings WHERE category='line_not_sent'",
  ).all<{ id: string; source_ref: string }>()
  const id = (ref: string) => findings.results.find(f => f.source_ref === ref)!.id
  expect(original.findings.map(f => f.id)).toEqual(
    expect.arrayContaining([id(acceptedRef), id(coveredRef), id(uncertainRef), id(missingRef)]),
  )
  await updateAuditFinding(local, auth, id(coveredRef), {
    expectedRevision: 1,
    status: 'acknowledged',
    noteJa: '確認中',
  })
  await env.DB.batch([
    env.DB.prepare("UPDATE line_delivery_reports SET state='accepted' WHERE id=?").bind(acceptedRef),
    env.DB.prepare("UPDATE line_delivery_reports SET state='covered',reason='covered_by_host_line' WHERE id=?").bind(
      coveredRef,
    ),
    env.DB.prepare("UPDATE line_delivery_reports SET state='unknown' WHERE id=?").bind(uncertainRef),
    env.DB.prepare('DELETE FROM line_delivery_reports WHERE id=?').bind(missingRef),
  ])
  const actionable = (await list()).findings.map(f => f.id)
  expect(actionable).toEqual(expect.arrayContaining([id(uncertainRef), id(missingRef)]))
  expect(actionable).not.toContain(id(acceptedRef))
  expect(actionable).not.toContain(id(coveredRef))
  const history = await dailyAuditDetail(local, auth, original.runs[0].id)
  expect(history.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: id(acceptedRef), status: 'open', revision: 1 }),
      expect.objectContaining({
        id: id(coveredRef),
        status: 'acknowledged',
        revision: 2,
        details: expect.objectContaining({ noteJa: '確認中' }),
      }),
    ]),
  )
})

it('marks missing encrypted source context as unverified instead of sending unminimized content to AI', async () => {
  await source()
  await env.DB.prepare('UPDATE inbox SET content_cipher=NULL WHERE id=?').bind(ids.item).run()
  await auditTenant(local, ids.tenant)
  expect(model).not.toHaveBeenCalled()
  expect((await list()).runs[0]).toMatchObject({ status: 'partial', report: { counts: { unreadable: 1 } } })
})
it('bounds quality review at twelve cases and exposes the unreviewed range', async () => {
  for (let n = 0; n < 13; n++) await source('accepted', undefined, undefined, '別々のカード ' + n)
  await auditTenant(local, ids.tenant)
  expect(model).toHaveBeenCalledTimes(1)
  expect((await list()).runs[0]).toMatchObject({
    status: 'partial',
    report: { counts: { records: 13, sampled: 12, unsampled: 1 } },
  })
})
it('keeps collection errors visible and retries their email independently', async () => {
  const ref = await source()
  await env.DB.prepare("UPDATE line_delivery_reports SET inbox_ids='invalid-json' WHERE id=?").bind(ref).run()
  mail.mockRejectedValueOnce(Error('synthetic mail offline'))
  await auditTenant(local, ids.tenant)
  expect((await list()).runs[0]).toMatchObject({ status: 'failed', mailState: 'pending' })
  now += 301000
  await auditTenant(local, ids.tenant)
  expect((await list()).runs[0]).toMatchObject({ status: 'failed', mailState: 'sent' })
  expect(mail).toHaveBeenCalledTimes(2)
  expect(model).not.toHaveBeenCalled()
})
it('encrypts finding evidence and expires readable audit bodies after thirty days', async () => {
  await source('failed')
  await auditTenant(local, ids.tenant)
  const row = await env.DB.prepare('SELECT details_cipher FROM daily_audit_findings').first<{
    details_cipher: string
  }>()
  expect(row!.details_cipher).not.toContain('通知できなかった')
  now += 31 * 86400000
  const result = await list()
  expect(result.runs[0].report).toBeNull()
  expect(result.findings[0].details).toBeNull()
})

it.each([0, 1])('separates an unconfirmed inquiry from LINE transport failure, preserving urgency %i', async urgent => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const reportId = await source('failed', crypto.randomUUID(), 'Here are the corrected documents. Thank you.')
  await env.DB.prepare(
    "UPDATE line_delivery_reports SET source_kind='inquiry',source_id=?,reason='line_not_sent' WHERE id=?",
  )
    .bind(ids.item, reportId)
    .run()
  const item = await inbox(local, ids.tenant, ids.item)
  const content = ContentSchema.parse(await open(local, inboxAad(item), item.content_cipher!))
  await env.DB.prepare("UPDATE inbox SET reason='semantic_language_unsupported',urgent=?,content_cipher=? WHERE id=?")
    .bind(urgent, await seal(local, inboxAad(item), { ...content, authenticated: false }), ids.item)
    .run()
  await auditTenant(local, ids.tenant)
  const result = await list()
  expect(result.findings.map(f => f.category)).not.toContain('line_not_sent')
  expect(result.findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ category: 'notification_intent_review', severity: urgent ? 'high' : 'medium' }),
    ]),
  )
  expect(result.runs[0].report?.counts.failed).toBe(0)
  expect(model).not.toHaveBeenCalled()
})

it('uses the same current FAQ veto for host routing, new inquiry reports and older unrecorded audit decisions', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const reportId = await source('failed', crypto.randomUUID(), 'Can we check in at 13:00?')
  const item = await inbox(local, ids.tenant, ids.item)
  const content = ContentSchema.parse(await open(local, inboxAad(item), item.content_cipher!))
  const views = structuredViews(content.body, content.structure)
  content.notificationIntent = await assessNotificationIntent(local, views, mockProviders().mock)
  const p = await property(local, ids.tenant, ids.property)
  const factsRow = await env.DB.prepare(
    'SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?',
  )
    .bind(ids.tenant, ids.property, p.facts_revision)
    .first<{ facts_cipher: string }>()
  const facts = FactsSchema.parse(
    await open(local, `facts:${ids.tenant}:${ids.property}:${p.facts_revision}`, factsRow!.facts_cipher),
  )
  const semantic = await assessSemanticFaq(
    local,
    views,
    await faqs(local, p),
    facts,
    mockProviders({ classification: { request: 'no_request', faq: 'none', language: 'en' } }).mock,
  )
  expect(content.notificationIntent.answer.choice).toBe('attention')
  expect(semantic.answers.request_scope.choice).toBe('no_request')
  await env.DB.batch([
    env.DB.prepare("UPDATE inbox SET decision_json=?,content_cipher=?,reason='semantic_faq_unclear' WHERE id=?").bind(
      JSON.stringify(semantic),
      await seal(local, inboxAad(item), content),
      item.id,
    ),
    env.DB.prepare(
      "UPDATE line_delivery_reports SET source_kind='inquiry',source_id=?,reason='line_not_sent' WHERE id=?",
    ).bind(item.id, reportId),
  ])
  const updated = await inbox(local, ids.tenant, item.id)
  expect((await prepareInquiryNotification(local, updated, content)).decision).toBe('operator')
  expect(await inquiryLineReportStatements(local, updated, content)).toEqual([])
  const stale = { ...updated, decision_json: JSON.stringify({ ...semantic, contextKey: 'a'.repeat(43) }) }
  expect((await prepareInquiryNotification(local, stale, content)).decision).toBe('reference')
  expect(await inquiryLineReportStatements(local, stale, content)).toHaveLength(1)
  await auditTenant(local, ids.tenant)
  const result = await list()
  expect(result.findings.map(f => f.category)).toEqual(['notification_intent_review'])
  expect(result.runs[0].report?.counts.failed).toBe(0)
})

it('records a verified stored urgency and audits the intake snapshot after the inbox judgment changes', async () => {
  local.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  const parsed = parseAirbnbEmail({ html: verifiedNotification('Can we check in at 13:00?') }, { strict: true })
  const body = parsed.contextText!
  const content = await seedInbox('review', ids.item, 'gmail-message', now, {
    body,
    structure: structureNotification(body.split('\n'), parsed.warnings),
    draft: '',
    draftSource: 'none',
  })
  await env.DB.prepare("UPDATE inbox SET urgent=1,reason='no_request_detected' WHERE id=?").bind(ids.item).run()
  const item = await inbox(local, ids.tenant, ids.item)
  expect((await prepareInquiryNotification(local, item, content)).decision).toBe('exception')
  const statements = await inquiryLineReportStatements(local, item, content)
  expect(statements).toHaveLength(1)
  await env.DB.batch(statements)
  await flushLineReports(local, ids.tenant)
  expect(
    await env.DB.prepare('SELECT state FROM line_delivery_reports WHERE source_id=?').bind(item.id).first(),
  ).toEqual({ state: 'waiting' })
  await env.DB.batch([
    env.DB.prepare("UPDATE line_delivery_reports SET state='failed',reason='line_not_sent' WHERE source_id=?").bind(
      item.id,
    ),
    env.DB.prepare("UPDATE inbox SET urgent=0,reason='semantic_faq_unclear' WHERE id=?").bind(item.id),
  ])
  now += 1000
  await auditTenant(local, ids.tenant)
  const result = await list()
  expect(result.findings.map(f => f.category)).toEqual(['line_not_sent'])
  expect(result.runs[0].report?.counts.failed).toBe(1)
})

it.each(['accepted', 'failed'] as const)(
  'audits a stale inquiry timeout when the second LINE route is %s',
  async second => {
    const reportId = await source('failed')
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE line_delivery_reports SET source_kind='inquiry',source_id=?,reason='line_not_sent' WHERE id=?",
      ).bind(ids.item, reportId),
      env.DB.prepare(
        'INSERT INTO notification_events(id,tenant_id,source_hash,not_before,urgent,created_at,expires_at) VALUES(?,?,?,?,0,?,?)',
      ).bind(ids.item, ids.tenant, 'source', now, now, now + 60000),
    ])
    for (const [recipient, channel, state] of [
      ['host-one', 'line', 'accepted'],
      ['host-two', 'line', second],
      ['operator', 'email', 'cancelled'],
    ]) {
      await env.DB.batch([
        env.DB.prepare(
          'INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled) VALUES(?,?,?,?,?)',
        ).bind(recipient, ids.tenant, 'profile', +(channel === 'email'), +(channel === 'line')),
        env.DB.prepare(
          'INSERT INTO notification_batches(id,tenant_id,recipient_id,channel,route_hash,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)',
        ).bind(recipient, ids.tenant, recipient, channel, recipient, state, now, now + 60000),
        env.DB.prepare('INSERT INTO notification_deliveries(event_id,recipient_id,batch_id) VALUES(?,?,?)').bind(
          ids.item,
          recipient,
          recipient,
        ),
      ])
    }
    await auditTenant(local, ids.tenant)
    const result = await list()
    expect(result.findings.map(f => f.category)).toEqual(second === 'accepted' ? [] : ['line_not_sent'])
    expect(mail).toHaveBeenCalledTimes(second === 'accepted' ? 0 : 1)
    await flushLineReports(local, ids.tenant)
    expect(
      await env.DB.prepare('SELECT state,mail_state FROM line_delivery_reports WHERE id=?').bind(reportId).first(),
    ).toMatchObject(second === 'accepted' ? { state: 'covered', mail_state: 'cancelled' } : { state: 'failed' })
  },
)

it('detects a missing Japanese reading even when the model reports no quality finding', async () => {
  await source()
  const item = await inbox(local, ids.tenant, ids.item)
  const content = (await open(local, inboxAad(item), item.content_cipher!)) as import('../src/managed/types').Content
  content.lineLanguage = {
    version: 'line-language-v1',
    sourceKey: 'synthetic-key',
    status: 'failed',
    guestJa: '',
    replyJa: '',
  }
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
    .bind(await seal(local, inboxAad(item), content), ids.item)
    .run()
  await auditTenant(local, ids.tenant)
  const result = await list()
  expect(result.findings).toEqual(
    expect.arrayContaining([expect.objectContaining({ category: 'reply_translation_failed', severity: 'medium' })]),
  )
  expect(result.runs[0].report?.counts.accepted).toBe(1)
  expect(result.runs[0].report?.counts.failed).toBe(0)
  expect(mail).toHaveBeenCalledTimes(1)
})

it('reports a day on which most mail was held as unreadable, without opening any content', async () => {
  const hold = async (n: number, reason: string) => {
    for (let k = 0; k < n; k++) {
      const id = crypto.randomUUID()
      await seedInbox('review', id, 'held-' + reason + '-' + id, now - 60000 - k)
      await env.DB.prepare('UPDATE inbox SET reason=? WHERE id=?').bind(reason, id).run()
    }
  }
  await hold(3, 'mail_context_ambiguous')
  await hold(1, 'semantic_language_unsupported')
  await auditTenant(local, ids.tenant)
  const found = (await list()).findings.filter(f => f.category === 'notification_held')
  expect(found).toHaveLength(1)
  expect(found[0].severity).toBe('high')
  expect(mail).toHaveBeenCalled()
})
it('does not report a few held mails, or a minority of a busy day', async () => {
  const hold = async (n: number, reason: string) => {
    for (let k = 0; k < n; k++) {
      const id = crypto.randomUUID()
      await seedInbox('review', id, 'held-' + reason + '-' + id, now - 60000 - k)
      await env.DB.prepare('UPDATE inbox SET reason=? WHERE id=?').bind(reason, id).run()
    }
  }
  await hold(2, 'mail_context_ambiguous')
  await auditTenant(local, ids.tenant)
  expect((await list()).findings.some(f => f.category === 'notification_held')).toBe(false)
  await reset()
  auth = await seed('draft_only')
  await hold(3, 'mail_context_ambiguous')
  await hold(7, 'semantic_language_unsupported')
  await auditTenant(local, ids.tenant)
  expect((await list()).findings.some(f => f.category === 'notification_held')).toBe(false)
})
