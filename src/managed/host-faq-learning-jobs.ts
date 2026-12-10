import { db } from './db'
import { draftOnlyGuarded, type Connection, type ManagedEnv } from './types'

export const HOST_FAQ_LEARNING_ACTOR = 'system:host-faq-learning'
export const HOST_FAQ_LEARNING_LEASE_MS = 120000
const HOUR = 3600000
const DAY = 24 * HOUR
export const hostFaqRetryObjectName = (connectionId: string) => 'host-faq-learning:' + connectionId

export function hostFaqLearningEnabled(env: ManagedEnv): boolean {
  return (
    draftOnlyGuarded(env) &&
    env.BETA_ENABLED === 'true' &&
    env.SEMANTIC_FAQ_ENABLED === 'true' &&
    env.KEY_ROTATION_ENABLED !== 'true'
  )
}

export function hostFaqJobDeadline(now: number, before: number, ...sourceDeadlines: number[]): number {
  return Math.min(now + 6 * HOUR, before * 1000, ...sourceDeadlines)
}

export function nextHostFaqAttempt(reason: string, attempts: number, deadline: number, now: number): number | null {
  if (attempts >= 3) return null
  let next: number
  if (/^jev_api_failed:(?:network|timeout|http_(?:408|425|429|5\d\d))$/.test(reason)) {
    next = now + (attempts === 1 ? 5 * 60000 : HOUR)
  } else if (/^(?:host_faq_learning_quota|ai_quota_exhausted:daily_(?:calls|chars))$/.test(reason)) {
    next = (Math.floor(now / DAY) + 1) * DAY + 1000
  } else {
    return null
  }
  return next < deadline ? next : null
}

export async function dueHostFaqMessages(env: ManagedEnv, c: Connection, now: number) {
  return (
    await db(env)
      .prepare(
        `SELECT h.message_id FROM host_faq_learning_jobs j JOIN airbnb_message_links h ON j.notice_id=h.id
         WHERE h.tenant_id=? AND h.connection_id=? AND j.due_at<=? AND j.expires_at>?
         ORDER BY j.due_at,h.id LIMIT 5`,
      )
      .bind(c.tenant_id, c.id, now, now)
      .all<{ message_id: string }>()
  ).results
}

export async function scheduleHostFaqLearning(env: ManagedEnv): Promise<void> {
  if (!hostFaqLearningEnabled(env)) return
  const now = Date.now()
  const d = db(env)
  const expired = await d
    .prepare(
      `SELECT h.id,h.tenant_id,h.connection_id FROM host_faq_learning_jobs j JOIN airbnb_message_links h ON h.id=j.notice_id
       WHERE j.expires_at<=? ORDER BY j.expires_at,h.id LIMIT 25`,
    )
    .bind(now)
    .all<{ id: string; tenant_id: string; connection_id: string }>()
  if (expired.results.length)
    await d.batch(
      expired.results.flatMap(h => [
        d
          .prepare(
            `INSERT INTO audit_events(id,tenant_id,connection_id,event,actor_id,decision_json,result,created_at)
             SELECT ?,?,?,'host_faq_learning_result',?,?,'skipped',?
             WHERE EXISTS(SELECT 1 FROM host_faq_learning_jobs WHERE notice_id=? AND expires_at<=?)`,
          )
          .bind(
            crypto.randomUUID(),
            h.tenant_id,
            h.connection_id,
            HOST_FAQ_LEARNING_ACTOR,
            JSON.stringify({ source: 'natural', stage: 'retry', reason: 'retry_window_expired' }),
            now,
            h.id,
            now,
          ),
        d.prepare('DELETE FROM host_faq_learning_jobs WHERE notice_id=? AND expires_at<=?').bind(h.id, now),
      ]),
    )
  const due = await d
    .prepare(
      `SELECT h.connection_id FROM host_faq_learning_jobs j JOIN airbnb_message_links h ON h.id=j.notice_id
       JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id AND c.status='active'
       JOIN tenants t ON t.id=h.tenant_id AND t.status='active'
       JOIN mailbox_settings s ON s.tenant_id=h.tenant_id AND s.connection_id=h.connection_id AND s.enabled=1
       WHERE j.due_at<=? AND j.expires_at>? AND s.started_at<=? AND s.ends_at>?
       GROUP BY h.connection_id ORDER BY MIN(j.due_at),h.connection_id LIMIT 50`,
    )
    .bind(now, now, now / 1000, now / 1000)
    .all<{ connection_id: string }>()
  for (const row of due.results) await env.JOBS.send({ connectionId: row.connection_id, kind: 'host_faq_learning' })
}
