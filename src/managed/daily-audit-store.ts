import { z } from 'zod'
import { db, auditStatement, requireRole } from './db'
import { hash, open, seal } from './crypto'
import { fail, type Auth, type ManagedEnv } from './types'

export const AuditDetails = z
  .object({
    titleJa: z.string().max(180),
    evidenceJa: z.string().max(1200),
    causeJa: z.string().max(700),
    suggestedActionJa: z.string().max(900),
    verificationJa: z.array(z.string().max(300)).max(5),
    files: z.array(z.string().max(150)).max(5),
    inboxIds: z.array(z.string()).max(20),
    noteJa: z.string().max(500).default(''),
  })
  .strict()
export const AuditReport = z
  .object({
    summaryJa: z.string().max(1200),
    aiStatus: z.enum(['not_needed', 'complete', 'failed']),
    counts: z.object({
      records: z.number(),
      accepted: z.number(),
      failed: z.number(),
      linePartiallySent: z.number().int().nonnegative().optional(),
      unknown: z.number(),
      sampled: z.number(),
      inquiries: z.number().optional(),
      sampledAcceptedReports: z.number().optional(),
      unreadable: z.number(),
      unsampled: z.number(),
      newFindings: z.number(),
      learnedFaqReuse: z
        .object({
          acceptedInquiries: z.number().int().nonnegative(),
          trackedCopyable: z.number().int().nonnegative(),
        })
        .strict()
        .optional(),
      lineScheduleTiming: z
        .object({
          measured: z.number().int().nonnegative(),
          overMinute: z.number().int().nonnegative(),
          longestMs: z.number().int().nonnegative().nullable(),
        })
        .strict()
        .optional(),
    }),
    collectionTruncated: z.boolean(),
    findingIds: z.array(z.string()).max(400).default([]),
    limitationsJa: z.array(z.string().max(500)).max(8),
  })
  .strict()
export interface AuditRun {
  id: string
  tenant_id: string
  run_day: string
  window_start: number
  window_end: number
  status: string
  report_cipher: string | null
  counts_json: string
  new_findings: number
  created_at: number
  completed_at: number | null
  content_expires_at: number
  lease_until: number
  attempts: number
  mail_state: string
  mail_attempts: number
  mail_next_at: number
}
export interface AuditFinding {
  id: string
  tenant_id: string
  category: string
  severity: string
  status: string
  source_ref: string
  details_cipher: string | null
  revision: number
  first_seen_at: number
  last_seen_at: number
  last_run_id: string
  content_expires_at: number
}
export const runAad = (tenant: string, id: string) => `daily-audit:${tenant}:${id}`
export const findingAad = (tenant: string, id: string) => `daily-finding:${tenant}:${id}`
export const dailyAuditCoordinator = (env: ManagedEnv, tenant: string) =>
  env.MAILBOX.getByName('daily-audit:' + tenant, { locationHint: 'apac-ne' })

export async function saveAuditFinding(
  env: ManagedEnv,
  run: AuditRun,
  input: {
    category: string
    severity: 'high' | 'medium' | 'low'
    sourceRef: string
    details: z.infer<typeof AuditDetails>
  },
) {
  const fingerprint = await hash(JSON.stringify([run.tenant_id, input.category, input.sourceRef])),
    id = fingerprint,
    now = Date.now()
  const details = AuditDetails.parse(input.details)
  const cipher = await seal(env, findingAad(run.tenant_id, id), details)
  const result = await db(env)
    .prepare(
      `INSERT INTO daily_audit_findings(id,tenant_id,fingerprint,category,severity,source_ref,details_cipher,first_seen_at,last_seen_at,last_run_id,content_expires_at,retain_until)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,fingerprint) DO NOTHING`,
    )
    .bind(
      id,
      run.tenant_id,
      fingerprint,
      input.category,
      input.severity,
      input.sourceRef,
      cipher,
      now,
      now,
      run.id,
      now + 30 * 86400000,
      now + 180 * 86400000,
    )
    .run()
  if (result.meta.changes === 1) return 1
  // Human status and review notes survive recurring observations. Never reopen the same evidence automatically.
  await db(env)
    .prepare('UPDATE daily_audit_findings SET last_seen_at=?,last_run_id=? WHERE tenant_id=? AND id=?')
    .bind(now, run.id, run.tenant_id, id)
    .run()
  return 0
}

async function readReport(env: ManagedEnv, r: AuditRun) {
  if (!r.report_cipher || r.content_expires_at <= Date.now()) return null
  try {
    return AuditReport.parse(await open(env, runAad(r.tenant_id, r.id), r.report_cipher))
  } catch {
    return null
  }
}
async function readDetails(env: ManagedEnv, f: AuditFinding) {
  if (!f.details_cipher || f.content_expires_at <= Date.now()) return null
  try {
    return AuditDetails.parse(await open(env, findingAad(f.tenant_id, f.id), f.details_cipher))
  } catch {
    return null
  }
}
export async function dailyAuditList(env: ManagedEnv, auth: Auth) {
  requireRole(auth, ['owner', 'reviewer'])
  const runs = await db(env)
    .prepare('SELECT * FROM daily_audit_runs WHERE tenant_id=? ORDER BY created_at DESC,id DESC LIMIT 14')
    .bind(auth.tenantId)
    .all<AuditRun>()
  const findings = await db(env)
    .prepare(
      `SELECT f.* FROM daily_audit_findings f
      WHERE f.tenant_id=? AND f.status IN ('open','acknowledged')
        AND NOT (f.category='line_not_sent' AND EXISTS (
          SELECT 1 FROM line_delivery_reports r
          WHERE r.tenant_id=f.tenant_id AND r.id=f.source_ref
            AND (r.state='accepted' OR (r.state='covered' AND r.reason='covered_by_host_line'))
        ))
      ORDER BY CASE f.severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,f.last_seen_at DESC,f.id LIMIT 51`,
    )
    .bind(auth.tenantId)
    .all<AuditFinding>()
  return {
    enabled: env.DAILY_AUDIT_ENABLED === 'true',
    scheduleJa: '毎日9:00（日本時間）',
    autoFixEnabled: false as const,
    findingsTruncated: findings.results.length > 50,
    runs: await Promise.all(
      runs.results.map(async r => ({
        id: r.id,
        runDay: r.run_day,
        windowStart: r.window_start,
        windowEnd: r.window_end,
        status: r.status,
        createdAt: r.created_at,
        completedAt: r.completed_at,
        mailState: r.mail_state,
        report: await readReport(env, r),
      })),
    ),
    findings: await Promise.all(
      findings.results.slice(0, 50).map(async f => ({
        id: f.id,
        category: f.category,
        severity: f.severity,
        status: f.status,
        revision: f.revision,
        firstSeenAt: f.first_seen_at,
        lastSeenAt: f.last_seen_at,
        details: await readDetails(env, f),
      })),
    ),
  }
}
export async function dailyAuditDetail(env: ManagedEnv, auth: Auth, id: string) {
  requireRole(auth, ['owner', 'reviewer'])
  const r = await db(env)
    .prepare('SELECT * FROM daily_audit_runs WHERE tenant_id=? AND id=?')
    .bind(auth.tenantId, id)
    .first<AuditRun>()
  if (!r) fail('not_found', 404)
  const findings = await db(env)
    .prepare(
      'SELECT * FROM daily_audit_findings WHERE tenant_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY first_seen_at,id LIMIT 400',
    )
    .bind(auth.tenantId, JSON.stringify((await readReport(env, r))?.findingIds ?? []))
    .all<AuditFinding>()
  return {
    id: r.id,
    runDay: r.run_day,
    status: r.status,
    windowStart: r.window_start,
    windowEnd: r.window_end,
    report: await readReport(env, r),
    findings: await Promise.all(
      findings.results.map(async f => ({
        id: f.id,
        status: f.status,
        revision: f.revision,
        severity: f.severity,
        category: f.category,
        details: await readDetails(env, f),
      })),
    ),
  }
}
export async function updateAuditFinding(env: ManagedEnv, auth: Auth, id: string, raw: unknown) {
  requireRole(auth, ['owner', 'reviewer'])
  const input = z
    .object({
      expectedRevision: z.number().int().positive(),
      status: z.enum(['acknowledged', 'resolved', 'dismissed']),
      noteJa: z.string().trim().max(500),
    })
    .strict()
    .parse(raw)
  const old = await db(env)
    .prepare('SELECT * FROM daily_audit_findings WHERE tenant_id=? AND id=?')
    .bind(auth.tenantId, id)
    .first<AuditFinding>()
  if (!old) fail('not_found', 404)
  const details = await readDetails(env, old)
  if (!details || old.revision !== input.expectedRevision) fail('version_conflict', 409)
  const cipher = await seal(env, findingAad(auth.tenantId, id), { ...details, noteJa: input.noteJa })
  const results = await db(env).batch([
    db(env)
      .prepare(
        `UPDATE daily_audit_findings SET status=?,details_cipher=?,revision=revision+1 WHERE tenant_id=? AND id=? AND revision=? AND details_cipher=?
      AND EXISTS(SELECT 1 FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=daily_audit_findings.tenant_id AND m.user_id=? AND m.role IN ('owner','reviewer') AND t.status='active')`,
      )
      .bind(input.status, cipher, auth.tenantId, id, input.expectedRevision, old.details_cipher, auth.userId),
    db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,event,actor_id,result,decision_json,created_at) SELECT ?,tenant_id,'daily_audit_finding_updated',?,?,?,? FROM daily_audit_findings WHERE tenant_id=? AND id=? AND revision=? AND details_cipher=?`,
      )
      .bind(
        crypto.randomUUID(),
        auth.userId,
        input.status,
        JSON.stringify({ findingId: id }),
        Date.now(),
        auth.tenantId,
        id,
        input.expectedRevision + 1,
        cipher,
      ),
  ])
  if (results[0].meta.changes !== 1) fail('version_conflict', 409)
  return { id, status: input.status, revision: input.expectedRevision + 1 }
}

export async function dailyAuditMail(env: ManagedEnv, tenant: string) {
  const { reportAudienceAllowed } = await import('./line-delivery-reports')
  const { emailReady } = await import('./notification-settings')
  const now = Date.now()
  const rows = await db(env)
    .prepare(
      "SELECT * FROM daily_audit_runs WHERE tenant_id=? AND status<>'running' AND report_cipher IS NOT NULL AND content_expires_at>? AND mail_state IN ('pending','sending') AND mail_next_at<=? ORDER BY created_at LIMIT 3",
    )
    .bind(tenant, now, now)
    .all<AuditRun>()
  for (const row of rows.results) {
    const claim = await db(env)
      .prepare(
        "UPDATE daily_audit_runs SET mail_state='sending',mail_attempts=mail_attempts+1,mail_next_at=? WHERE tenant_id=? AND id=? AND mail_state IN ('pending','sending') AND mail_next_at<=?",
      )
      .bind(now + 120000, tenant, row.id, now)
      .run()
    if (claim.meta.changes !== 1) continue
    try {
      if (!env.LINE_AUDIT_EMAIL || !emailReady(env, env.LINE_AUDIT_EMAIL)) throw Error('mail_unavailable')
      if (!(await reportAudienceAllowed(env, tenant, env.LINE_AUDIT_EMAIL))) {
        await db(env)
          .prepare("UPDATE daily_audit_runs SET mail_state='cancelled' WHERE id=? AND tenant_id=?")
          .bind(row.id, tenant)
          .run()
        continue
      }
      const report = await readReport(env, row)
      if (!report) throw Error('report_unavailable')
      const findings = await db(env)
        .prepare(
          `SELECT * FROM daily_audit_findings WHERE tenant_id=? AND id IN (SELECT value FROM json_each(?)) AND first_seen_at>=?
          ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, first_seen_at, id LIMIT 3`,
        )
        .bind(tenant, JSON.stringify(report.findingIds), row.created_at)
        .all<AuditFinding>()
      const lines = [report.summaryJa]
      for (const f of findings.results) {
        const d = await readDetails(env, f)
        if (d) lines.push('・' + d.titleJa)
      }
      if (row.new_findings > findings.results.length)
        lines.push('ほか ' + (row.new_findings - findings.results.length) + '件')
      lines.push('対応と根拠は日次監査で確認してください。', env.APP_ORIGIN + '/?view=daily-audit')
      const text = lines.join('\n'),
        html = '<pre>' + text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!) + '</pre>'
      const sent = await env.NOTIFICATION_EMAIL!.send({
        from: env.NOTIFICATION_EMAIL_FROM!,
        to: env.LINE_AUDIT_EMAIL,
        subject: 'Stay Inbox：日次監査で確認事項があります',
        text,
        html,
        headers: { 'X-Stay-Inbox-Daily-Audit': row.id },
      })
      await db(env).batch([
        db(env)
          .prepare("UPDATE daily_audit_runs SET mail_state='sent',mail_message_id=? WHERE id=? AND tenant_id=?")
          .bind(sent.messageId, row.id, tenant),
        auditStatement(env, {
          tenantId: tenant,
          actorId: 'system:daily-audit',
          event: 'daily_audit_mail',
          result: 'provider_accepted',
          decision: { runId: row.id },
        }),
      ])
    } catch {
      await db(env)
        .prepare("UPDATE daily_audit_runs SET mail_state='pending',mail_next_at=? WHERE id=? AND tenant_id=?")
        .bind(Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(row.mail_attempts, 6)), row.id, tenant)
        .run()
      console.warn(JSON.stringify({ event: 'daily_audit_mail_pending', runId: row.id }))
    }
  }
  const next = await db(env)
    .prepare(
      "SELECT MIN(mail_next_at) AS due FROM daily_audit_runs WHERE tenant_id=? AND report_cipher IS NOT NULL AND content_expires_at>? AND mail_state IN ('pending','sending') AND status<>'running'",
    )
    .bind(tenant, now)
    .first<{ due: number | null }>()
  return next?.due ?? null
}
