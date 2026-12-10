import { db } from './db'
import type { AuditRun } from './daily-audit-store'
import type { ManagedEnv } from './types'

export function recordLineRouteResult(
  env: ManagedEnv,
  tenant: string,
  recipient: string,
  inboxIds: string[],
  reason: string | null,
) {
  return db(env)
    .prepare(
      `UPDATE notification_line_routes SET accepted_at=?,stop_reason=?
      WHERE tenant_id=? AND recipient_id=? AND accepted_at IS NULL
        AND inbox_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(reason === null ? Date.now() : null, reason, tenant, recipient, JSON.stringify(inboxIds))
}

export async function newPartialLineDeliveries(
  env: ManagedEnv,
  run: Pick<AuditRun, 'tenant_id' | 'window_end' | 'id'>,
  now: number,
) {
  const rows = await db(env)
    .prepare(
      `WITH routes AS (
        SELECT p.inbox_id,p.recipient_id,CASE
          WHEN p.accepted_at IS NOT NULL THEN 'accepted'
          WHEN n.id IS NULL OR n.deleted_at IS NOT NULL OR n.line_enabled=0
            OR p.stop_reason IN ('inquiry_already_handled','no_request_detected','host_notice','notification_not_needed')
            THEN NULL
          WHEN d.event_id IS NOT NULL AND e.payload_cipher IS NOT NULL AND e.expires_at>?
            AND (d.batch_id IS NULL OR (b.channel='line' AND b.state='pending'
              AND b.payload_cipher IS NOT NULL AND b.expires_at>?))
            THEN 'pending'
          WHEN p.stop_reason IS NOT NULL THEN p.stop_reason
          WHEN i.status IN ('sent','closed') OR (i.reason='no_request_detected' AND i.urgent=0) THEN NULL
          WHEN e.id IS NULL OR e.expires_at<=? THEN 'notification_expired'
          ELSE 'line_result_not_recorded'
        END AS outcome
        FROM notification_line_routes p
        JOIN inbox i ON i.id=p.inbox_id AND i.tenant_id=p.tenant_id
        LEFT JOIN notification_recipients n ON n.id=p.recipient_id AND n.tenant_id=p.tenant_id
        LEFT JOIN notification_events e ON e.id=p.inbox_id AND e.tenant_id=p.tenant_id
        LEFT JOIN notification_deliveries d ON d.event_id=e.id AND d.recipient_id=p.recipient_id AND d.kind='inquiry'
        LEFT JOIN notification_batches b ON b.id=d.batch_id AND b.recipient_id=p.recipient_id AND b.tenant_id=p.tenant_id
        WHERE p.tenant_id=? AND p.planned_at<? AND NOT EXISTS(
          SELECT 1 FROM daily_audit_findings f WHERE f.tenant_id=p.tenant_id
            AND f.category='line_partially_sent' AND f.source_ref=p.inbox_id AND f.last_run_id<>?)
      )
      SELECT inbox_id,COUNT(*) AS planned,COUNT(CASE WHEN outcome='accepted' THEN 1 END) AS accepted,
        GROUP_CONCAT(CASE WHEN outcome<>'accepted' THEN recipient_id || ' / ' || outcome END, '、') AS missing
      FROM routes WHERE outcome IS NOT NULL GROUP BY inbox_id
      HAVING COUNT(CASE WHEN outcome='accepted' THEN 1 END) BETWEEN 1 AND COUNT(*)-1
        AND COUNT(CASE WHEN outcome='pending' THEN 1 END)=0
      ORDER BY inbox_id LIMIT 101`,
    )
    .bind(now, now, now, run.tenant_id, run.window_end, run.id)
    .all<{ inbox_id: string; planned: number; accepted: number; missing: string }>()
  return rows.results
}
