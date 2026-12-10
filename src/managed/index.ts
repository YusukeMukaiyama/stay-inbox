import { DAILY_AUDIT_CRON, enqueueDailyAudits } from './daily-audit'
import { dailyAuditCoordinator } from './daily-audit-store'
import { recoverNotificationWakes } from './notification-delivery'
import { hostFaqRetryObjectName, scheduleHostFaqLearning } from './host-faq-learning-jobs'
import { z } from 'zod'
import { requireAllowedHash } from './access'
import { readJsonLimited, BodyTooLargeError } from '../http'
import { bearerToken, verifyPubSubJwt } from '../google-oidc'
import { parseGmailPushEnvelope } from '../gmail-push'
import { managedApi } from './api'
import { beginOAuth, callback } from './auth'
import { ERROR_MESSAGES } from './error-messages'
import { hash } from './crypto'
import { audit, db, quota, connection } from './db'
import { admitIngress } from './ingress'
import { AUTO_RENEW_GRACE_SECONDS, autoExtendEnabled, betaEnabled } from './beta-mailbox'
import { lineLinkWebhook } from './line-link'
import { observePipeline } from './pipeline-observation'
import { uatSheetCoordinator } from './uat-sheets'
import { JobSchema, ManagedError, fail, rpcOutcome, sendReleased, type Connection, type ManagedEnv } from './types'
import { UI, UI_STYLE, UI_SCRIPT } from './ui'
import { ABOUT, PRIVACY } from './public-info'
export { MailboxCoordinator } from './mailbox'
export { Operations } from './operator'

const securityHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  // No other site may hold a window reference, frame the app or embed its responses.
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'x-frame-options': 'DENY',
}
function secured(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(securityHeaders)) headers.set(key, value)
  return new Response(response.body, { status: response.status, headers })
}
// Google sign-in and Gmail/Sheets authorization end in a top-level navigation, so a
// browser must not land on raw JSON. API clients keep the JSON error and status.
function wantsAuthErrorPage(request: Request): boolean {
  return (
    request.method === 'GET' &&
    new URL(request.url).pathname.startsWith('/auth/') &&
    (request.headers.get('accept') ?? '').includes('text/html')
  )
}
function authErrorPage(code: string, status: number): Response {
  const escape = (s: string) =>
    s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
  const message = ERROR_MESSAGES[code] ?? ERROR_MESSAGES.operation_failed
  // A wrong Google account is the common case: offer the account chooser directly.
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stay Inbox</title><link rel="stylesheet" href="/app.css"></head><body><main class="main"><div class="login"><h1>Googleとの連携を完了できませんでした</h1><p>${escape(message)}</p><a class="button" href="/auth/login?account=choose">別のGoogleアカウントでログイン</a><p><a href="/">アプリに戻る</a></p><p class="muted small">コード: ${escape(code)}</p></div></main></body></html>`
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...(status === 429 ? { 'retry-after': '60' } : {}) },
  })
}
export async function gmailWebhook(request: Request, env: ManagedEnv): Promise<Response> {
  await admitIngress(request, env, 'gmail')
  if (!env.PUBSUB_AUDIENCE || !env.PUBSUB_SERVICE_ACCOUNT || !env.PUBSUB_SUBSCRIPTION)
    fail('pubsub_not_configured', 503)
  const token = bearerToken(request)
  if (!token || token.length > 16000) fail('pubsub_auth_required', 401)
  try {
    await verifyPubSubJwt(token, { audience: env.PUBSUB_AUDIENCE, serviceAccount: env.PUBSUB_SERVICE_ACCOUNT })
  } catch {
    fail('pubsub_auth_rejected', 401)
  }
  const payload = await readJsonLimited(request, 64000)
  let note: ReturnType<typeof parseGmailPushEnvelope>
  try {
    note = parseGmailPushEnvelope(payload)
  } catch (error) {
    if (error instanceof z.ZodError) {
      // Fixed schema field names and issue codes only; never the values or Zod error message.
      const fields = new Set([
        'message',
        'data',
        'messageId',
        'publishTime',
        'subscription',
        'emailAddress',
        'historyId',
      ])
      const issues = error.issues.slice(0, 8).map(i => ({
        field: i.path.map(p => (typeof p === 'string' && fields.has(p) ? p : 'field')).join('.') || 'payload',
        code: i.code,
      }))
      console.warn(JSON.stringify({ event: 'managed_push_format_rejected', issues }))
    }
    throw error
  }
  if (note.subscription !== env.PUBSUB_SUBSCRIPTION) fail('pubsub_subscription_rejected', 403)
  const c = await db(env)
    .prepare("SELECT id,tenant_id FROM connections WHERE email_hash=? AND status IN ('active','degraded')")
    .bind(await hash(note.emailAddress))
    .first<{ id: string; tenant_id: string }>()
  if (!c) return new Response(null, { status: 204 }) // Revoked/unconnected mailbox has no work.
  if (!(await quota(env, c.tenant_id, `push:${c.id}`, 60, 1, new Date().toISOString().slice(0, 16))))
    fail('push_rate_limited', 429)
  // Ack only after durable enqueue; no notification history ID becomes the authoritative cursor.
  await env.JOBS.send({ connectionId: c.id })
  await observePipeline('push_accepted', c, { publishedAtMs: note.publishTime ? Date.parse(note.publishTime) : NaN })
  return new Response(null, { status: 204 })
}
async function runMaintenance(env: ManagedEnv): Promise<void> {
  // Restore alarms independently of Gmail intake; an expired UAT also deletes its local grant.
  const exports = await db(env)
    .prepare('SELECT tenant_id FROM uat_sheet_exports WHERE enabled=1 LIMIT 100')
    .all<{ tenant_id: string }>()
  for (const row of exports.results) {
    try {
      rpcOutcome(await uatSheetCoordinator(env, row.tenant_id).flushUatSheet(row.tenant_id))
    } catch {
      console.warn(JSON.stringify({ event: 'uat_sheet_maintenance_unavailable' }))
    }
  }
  const beta = betaEnabled(env)
  // With automatic continuation, a window that ended within the last day still gets a
  // catch-up, which starts its next run (see autoRenewBetaMailbox).
  const grace = beta && autoExtendEnabled(env) ? AUTO_RENEW_GRACE_SECONDS : 0
  const saved = await db(env)
    .prepare("SELECT cursor FROM scheduler_state WHERE id='connections'")
    .first<{ cursor: string }>()
  const page = (cursor: string) =>
    db(env)
      .prepare(
        `SELECT c.id FROM connections c JOIN tenants t ON t.id=c.tenant_id
    WHERE c.status IN ('active','degraded'${beta ? ",'reconnect_required'" : ''}) AND t.status='active' AND c.id>?
    ${beta ? 'AND EXISTS(SELECT 1 FROM mailbox_settings s WHERE s.tenant_id=c.tenant_id AND s.connection_id=c.id AND s.enabled=1 AND s.ends_at>unixepoch()-?)' : ''}
    ORDER BY c.id LIMIT 101`,
      )
      .bind(cursor, ...(beta ? [grace] : []))
      .all<{ id: string }>()
  let rows = await page(saved?.cursor ?? '')
  if (!rows.results.length && saved?.cursor) rows = await page('')
  const selected = rows.results.slice(0, 100)
  // Beta mailboxes with an open intake window get a catch-up, which also runs owner
  // follow-ups while a mailbox needs reconnecting; others only renew and reconcile.
  for (const c of selected) await env.JOBS.send({ connectionId: c.id, kind: beta ? 'catchup' : 'maintenance' })
  await db(env)
    .prepare(
      "INSERT INTO scheduler_state(id,cursor) VALUES('connections',?) ON CONFLICT(id) DO UPDATE SET cursor=excluded.cursor",
    )
    .bind(rows.results.length > 100 ? selected[99].id : '')
    .run()
  const now = Date.now()
  if (env.DAILY_AUDIT_ENABLED === 'true' && env.KEY_ROTATION_ENABLED !== 'true') {
    const pending = await db(env)
      .prepare(
        `SELECT DISTINCT tenant_id FROM daily_audit_runs WHERE (status IN ('running','failed') AND lease_until<=? AND attempts<3) OR (mail_state IN ('pending','sending') AND report_cipher IS NOT NULL AND mail_next_at<=? AND content_expires_at>?) LIMIT 100`,
      )
      .bind(now, now, now)
      .all<{ tenant_id: string }>()
    for (const row of pending.results)
      rpcOutcome(await dailyAuditCoordinator(env, row.tenant_id).auditDaily(row.tenant_id))
  }
  for (let page = 0; page < 10; page++) {
    const deleted = await db(env).batch([
      db(env)
        .prepare(
          'DELETE FROM oauth_states WHERE state_hash IN (SELECT state_hash FROM oauth_states WHERE expires_at<? ORDER BY expires_at LIMIT 1000)',
        )
        .bind(now),
      db(env)
        .prepare(
          'DELETE FROM oauth_redeemed_states WHERE state_hash IN (SELECT state_hash FROM oauth_redeemed_states WHERE expires_at<? ORDER BY expires_at LIMIT 1000)',
        )
        .bind(now),
      db(env)
        .prepare(
          'DELETE FROM sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE expires_at<? ORDER BY expires_at LIMIT 1000)',
        )
        .bind(now),
      db(env)
        .prepare(
          'DELETE FROM inbox WHERE id IN (SELECT id FROM inbox WHERE expires_at<? ORDER BY expires_at LIMIT 1000)',
        )
        .bind(now),
      db(env)
        .prepare(
          'DELETE FROM airbnb_message_links WHERE id IN (SELECT id FROM airbnb_message_links WHERE expires_at<? ORDER BY expires_at LIMIT 1000)',
        )
        .bind(now),
      db(env)
        .prepare(
          "UPDATE line_outbox SET state='expired',payload_cipher=NULL WHERE id IN (SELECT id FROM line_outbox WHERE state='pending' AND expires_at<? ORDER BY expires_at LIMIT 1000)",
        )
        .bind(now),
      db(env)
        .prepare(
          "UPDATE line_followups SET state='expired',payload_cipher=NULL WHERE id IN (SELECT id FROM line_followups WHERE state='pending' AND expires_at<? ORDER BY expires_at LIMIT 1000)",
        )
        .bind(now),
      db(env)
        .prepare(
          'DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE created_at<? ORDER BY created_at LIMIT 1000)',
        )
        .bind(now - 180 * 86400000),
      db(env)
        .prepare(
          'DELETE FROM usage WHERE (tenant_id,bucket,metric) IN (SELECT tenant_id,bucket,metric FROM usage WHERE bucket<? ORDER BY bucket LIMIT 1000)',
        )
        .bind(new Date(now - 32 * 86400000).toISOString().slice(0, 10)),
      db(env)
        .prepare(
          'UPDATE property_imports SET preview_cipher=NULL,preview_id=NULL,preview_user_id=NULL,preview_expires_at=NULL WHERE preview_expires_at<?',
        )
        .bind(now),
      db(env)
        .prepare(
          'UPDATE mailbox_settings SET pair_code_hash=NULL,pair_expires_at=NULL,candidate_cipher=NULL WHERE pair_expires_at<?',
        )
        .bind(now),
      db(env)
        .prepare(
          'UPDATE notification_recipients SET pair_code_hash=NULL,pair_expires_at=NULL,candidate_cipher=NULL WHERE pair_expires_at<?',
        )
        .bind(now),
      db(env)
        .prepare(
          'DELETE FROM notification_events WHERE id IN (SELECT id FROM notification_events WHERE expires_at<? LIMIT 1000)',
        )
        .bind(now),
      db(env).prepare(
        'DELETE FROM notification_reminder_stops WHERE event_id IN (SELECT s.event_id FROM notification_reminder_stops s WHERE NOT EXISTS(SELECT 1 FROM notification_events e WHERE e.id=s.event_id) LIMIT 1000)',
      ),
      db(env)
        .prepare(
          "UPDATE notification_batches SET state='failed',payload_cipher=NULL WHERE state='pending' AND expires_at<?",
        )
        .bind(now),
      db(env)
        .prepare('DELETE FROM notification_batches WHERE created_at<?')
        .bind(now - 30 * 86400000),
      db(env)
        .prepare(
          "UPDATE line_delivery_reports SET payload_cipher=NULL,mail_state='cancelled' WHERE content_expires_at<? AND payload_cipher IS NOT NULL",
        )
        .bind(now),
      db(env).prepare('DELETE FROM line_delivery_reports WHERE retain_until<?').bind(now),
      db(env)
        .prepare(
          "UPDATE daily_audit_runs SET report_cipher=NULL,mail_state='cancelled' WHERE content_expires_at<? AND report_cipher IS NOT NULL",
        )
        .bind(now),
      db(env)
        .prepare(
          'UPDATE daily_audit_findings SET details_cipher=NULL WHERE content_expires_at<? AND details_cipher IS NOT NULL',
        )
        .bind(now),
      db(env)
        .prepare('DELETE FROM daily_audit_runs WHERE created_at<?')
        .bind(now - 180 * 86400000),
      db(env).prepare('DELETE FROM daily_audit_findings WHERE retain_until<?').bind(now),
      db(env).prepare('DELETE FROM inquiry_identities WHERE expires_at<? AND inbox_id IS NULL').bind(now),
    ])
    if (deleted.every(r => r.meta.changes < 1000)) break
  }
  // Scan ambiguous attempts independently of the history cursor: a crash may happen after cursor advancement.
  const ambiguous = await db(env)
    .prepare("SELECT DISTINCT connection_id FROM inbox WHERE status IN ('sending','send_unknown') LIMIT 100")
    .all<{ connection_id: string }>()
  for (const c of ambiguous.results) await env.JOBS.send({ connectionId: c.connection_id, kind: 'maintenance' })
}
export async function maintenance(env: ManagedEnv): Promise<void> {
  const [result, notifications, learning] = await Promise.allSettled([
    runMaintenance(env),
    recoverNotificationWakes(env),
    scheduleHostFaqLearning(env),
  ])
  if (notifications.status === 'rejected') console.warn(JSON.stringify({ event: 'notification_wake_recovery_failed' }))
  if (learning.status === 'rejected') console.warn(JSON.stringify({ event: 'host_faq_learning_schedule_failed' }))
  if (result.status === 'rejected') throw result.reason
}
export default {
  async fetch(request: Request, env: ManagedEnv): Promise<Response> {
    try {
      const url = new URL(request.url)
      let response: Response
      if (url.pathname === '/health' && request.method === 'GET')
        response = Response.json({
          service: 'managed-mail',
          configured: Boolean(
            env.GOOGLE_CLIENT_ID &&
            env.GOOGLE_CLIENT_SECRET &&
            env.TOKEN_KEYRING &&
            env.TYPESAFE_API_KEY &&
            env.PUBSUB_TOPIC,
          ),
          sendEnabled: sendReleased(env),
        })
      else if (url.pathname === '/' && request.method === 'GET')
        response = new Response(UI, { headers: { 'content-type': 'text/html; charset=utf-8' } })
      else if (['/about', '/privacy'].includes(url.pathname) && request.method === 'GET')
        response = new Response(url.pathname === '/privacy' ? PRIVACY : ABOUT, {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      else if (url.pathname === '/app.js' && request.method === 'GET')
        response = new Response(UI_SCRIPT, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
      else if (url.pathname === '/app.css' && request.method === 'GET')
        response = new Response(UI_STYLE, { headers: { 'content-type': 'text/css; charset=utf-8' } })
      else if (url.pathname === '/auth/login' && request.method === 'GET')
        response = await beginOAuth(request, env, 'login')
      else if (url.pathname === '/auth/callback' && request.method === 'GET') {
        await admitIngress(request, env, 'oauth')
        response = await callback(request, env)
      } else if (url.pathname === '/webhooks/gmail' && request.method === 'POST')
        response = await gmailWebhook(request, env)
      else if (url.pathname === '/webhooks/line' && request.method === 'POST')
        response = await lineLinkWebhook(request, env)
      else if (/^\/webhooks\/line\/[0-9a-f-]{36}$/.test(url.pathname) && request.method === 'POST')
        response = await lineLinkWebhook(request, env, z.uuid().parse(url.pathname.split('/').at(-1)))
      else if (url.pathname.startsWith('/api/')) response = await managedApi(request, env)
      else response = new Response('not_found', { status: 404 })
      return secured(response)
    } catch (error) {
      const conflict =
        error instanceof Error &&
        /UNIQUE constraint failed: (config_versions|faq_versions|property_versions)\./.test(error.message)
      if (error instanceof Error && error.message.includes('import_preview_expired'))
        return secured(Response.json({ error: 'import_preview_expired' }, { status: 409 }))
      const capacity = error instanceof Error && error.message.includes('connection_capacity_exceeded')
      const status =
        error instanceof ManagedError
          ? error.status
          : error instanceof BodyTooLargeError
            ? 413
            : error instanceof z.ZodError || error instanceof SyntaxError
              ? 400
              : conflict || capacity
                ? 409
                : 503
      const code =
        error instanceof ManagedError
          ? error.code
          : capacity
            ? 'connection_capacity_exceeded'
            : error instanceof BodyTooLargeError
              ? 'body_too_large'
              : error instanceof z.ZodError
                ? 'invalid_input'
                : 'operation_failed'
      // Never log error.message, request URLs, bodies, tokens, or provider response bodies.
      console.warn(JSON.stringify({ event: 'managed_request_rejected', code, status }))
      if (wantsAuthErrorPage(request)) return secured(authErrorPage(code, status))
      return secured(
        Response.json({ error: code }, { status, headers: status === 429 ? { 'retry-after': '60' } : undefined }),
      )
    }
  },
  async queue(batch: MessageBatch<unknown>, env: ManagedEnv): Promise<void> {
    for (const message of batch.messages) {
      const parsed = JobSchema.safeParse(message.body)
      if (!parsed.success) {
        console.warn(JSON.stringify({ event: 'queue_invalid_job' }))
        message.ack()
        continue
      }
      const id = parsed.data.connectionId
      const context = { jobRef: message.id }
      const started = Date.now()
      try {
        if (batch.queue.endsWith('-dlq') && parsed.data.kind === 'host_faq_learning') {
          // The durable work remains eligible for the next scheduler pass through its deadline.
          console.warn(JSON.stringify({ event: 'host_faq_learning_job_exhausted', ...context }))
        } else if (batch.queue.endsWith('-dlq') && parsed.data.kind === 'daily_audit') {
          const c = await connection(env, id)
          await audit(env, {
            tenantId: c.tenant_id,
            actorId: 'system:daily-audit',
            event: 'daily_audit_queue_exhausted',
            result: 'failed',
          })
        } else if (batch.queue.endsWith('-dlq')) {
          const c = await db(env).prepare('SELECT * FROM connections WHERE id=?').bind(id).first<Connection>()
          if (c && ['active', 'degraded'].includes(c.status)) {
            await db(env)
              .prepare(
                "UPDATE connections SET status='degraded',last_error='queue_exhausted' WHERE id=? AND tenant_id=?",
              )
              .bind(id, c.tenant_id)
              .run()
            await audit(env, {
              tenantId: c.tenant_id,
              connectionId: id,
              event: 'queue_exhausted',
              actorId: 'system',
              result: 'degraded',
            })
            console.error(JSON.stringify({ event: 'managed_queue_exhausted', ...context }))
          }
        } else if (parsed.data.kind === 'daily_audit') {
          const c = await connection(env, id)
          rpcOutcome(await dailyAuditCoordinator(env, c.tenant_id).auditDaily(c.tenant_id))
        } else if (parsed.data.kind === 'host_faq_learning') {
          rpcOutcome(
            await env.MAILBOX.getByName(hostFaqRetryObjectName(id), { locationHint: 'apac-ne' }).retryHostFaqLearning(
              id,
            ),
          )
        } else {
          const c = await connection(env, id)
          await requireAllowedHash(env, c.email_hash, false, c.tenant_id)
          const mailbox = env.MAILBOX.getByName(id, { locationHint: 'apac-ne' })
          rpcOutcome(
            parsed.data.kind === 'maintenance'
              ? await mailbox.maintain(id)
              : parsed.data.kind === 'catchup'
                ? await mailbox.catchUp(id)
                : await mailbox.sync(id),
          )
          const pending = await db(env)
            .prepare(
              "SELECT id,tenant_id FROM inbox WHERE connection_id=? AND status IN ('sending','send_unknown') LIMIT 20",
            )
            .bind(id)
            .all<{ id: string; tenant_id: string }>()
          // Sync checks ambiguous attempts independently of incoming message history.
          if (pending.results.length)
            console.warn(JSON.stringify({ event: 'managed_send_needs_reconciliation', ...context }))
        }
        message.ack()
        console.info(JSON.stringify({ event: 'managed_job_completed', durationMs: Date.now() - started, ...context }))
      } catch (error) {
        if (error instanceof ManagedError && error.code === 'connection_not_found') message.ack()
        else {
          console.warn(
            JSON.stringify({
              event: 'managed_queue_retry',
              code: error instanceof ManagedError ? error.code : 'operation_failed',
              ...context,
            }),
          )
          // Both pushes and explicitly scoped catch-up reuse the existing hourly
          // quota, continuation cursor and queue/DLQ bounds.
          const delaySeconds =
            error instanceof ManagedError && error.code === 'sync_rate_limited'
              ? Math.ceil((3600000 - (Date.now() % 3600000)) / 1000) + 1
              : 60
          message.retry({ delaySeconds })
        }
      }
    }
  },
  async scheduled(controller: ScheduledController, env: ManagedEnv): Promise<void> {
    if (controller.cron === DAILY_AUDIT_CRON) {
      await enqueueDailyAudits(env)
      return
    }
    await maintenance(env)
  },
} satisfies ExportedHandler<ManagedEnv>
