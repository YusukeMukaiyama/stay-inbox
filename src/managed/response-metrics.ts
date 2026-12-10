import { db } from './db'
import { inboxWorkSql, inboxNonQuestionSql, inboxHostReplySql, inboxActionOnlySql } from './inbox-work'
import { SMALL_EDIT_MAX_PERMILLE } from './draft-edits'
import { fail, type Auth, type ManagedEnv } from './types'
import type { InboxMetricsDto } from './ui-contracts'

// Each statement inserts from the inbox row it measures, so a metric exists only for
// an inquiry of the same organization and mailbox. Numbers and timestamps only.

// The first LINE notification for the inquiry that the provider accepted.
export function notifiedStatement(env: ManagedEnv, tenantId: string, inboxId: string, at: number) {
  return db(env)
    .prepare(
      `INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,notified_at)
  SELECT tenant_id,connection_id,id,? FROM inbox WHERE tenant_id=? AND id=?
  ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET notified_at=excluded.notified_at WHERE inbox_metrics.notified_at IS NULL`,
    )
    .bind(at, tenantId, inboxId)
}
// A saved draft measures editing only. Completion is an explicit human action
// or a confirmed send, so saving never suppresses an unanswered reminder.
export function savedReplyStatement(
  env: ManagedEnv,
  item: { tenant_id: string; id: string },
  cipher: string,
  at: number,
  editPermille: number | null,
) {
  return db(env)
    .prepare(
      `INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,draft_saved_at,draft_edit_permille)
  SELECT tenant_id,connection_id,id,?,? FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=?
  ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET draft_saved_at=COALESCE(inbox_metrics.draft_saved_at,excluded.draft_saved_at),
   draft_edit_permille=excluded.draft_edit_permille`,
    )
    .bind(at, editPermille, item.tenant_id, item.id, cipher)
}
// The caller changes status and writes its completion audit in the same batch.
// Replace legacy timestamps that may have incorrectly recorded draft saving.
export function handledStatement(
  env: ManagedEnv,
  item: { tenant_id: string; id: string },
  at: number,
  winningAuditId?: string,
) {
  return db(env)
    .prepare(
      `INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,handled_at)
  SELECT tenant_id,connection_id,id,? FROM inbox WHERE tenant_id=? AND id=? AND status='closed' ${winningAuditId ? 'AND EXISTS(SELECT 1 FROM audit_events WHERE id=?)' : ''}
  ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET handled_at=excluded.handled_at`,
    )
    .bind(at, item.tenant_id, item.id, ...(winningAuditId ? [winningAuditId] : []))
}
// The first time a person who can act (owner or reviewer) received the content,
// from the LINE link or the inbox list. Best effort: measuring never hides mail.
export async function recordOpened(env: ManagedEnv, auth: Auth, inboxIds: string[]): Promise<void> {
  if (auth.role === 'viewer' || !inboxIds.length) return
  try {
    await db(env)
      .prepare(
        `INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,first_opened_at)
   SELECT tenant_id,connection_id,id,? FROM inbox WHERE tenant_id=? AND id IN (${inboxIds.map(() => '?').join(',')})
   ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET first_opened_at=excluded.first_opened_at WHERE inbox_metrics.first_opened_at IS NULL`,
      )
      .bind(Date.now(), auth.tenantId, ...inboxIds)
      .run()
  } catch {
    console.warn(JSON.stringify({ event: 'managed_metric_unavailable', metric: 'first_opened' }))
  }
}
// Unanswered for this long counts as overdue in the owner's summary.
export const FOLLOW_UP_AFTER_MINUTES = 180
const OPEN = '(' + inboxWorkSql('i') + ')',
  HANDLED = "i.status IN ('sent','closed')"
// Counts and medians over inquiries received in the period that are still retained.
// One D1 batch reads a consistent snapshot; medians use the middle one or two values.
export async function responseSummary(
  env: ManagedEnv,
  tenantId: string,
  days: number,
  overdueAfterMinutes = FOLLOW_UP_AFTER_MINUTES,
): Promise<InboxMetricsDto> {
  const now = Date.now(),
    since = now - days * 86400000,
    scope = [tenantId, since, now]
  const from =
    'FROM inbox i LEFT JOIN inbox_metrics m ON m.tenant_id=i.tenant_id AND m.inbox_id=i.id WHERE i.tenant_id=? AND i.created_at>=? AND i.expires_at>?'
  // Fixed column names only; the measured span never goes below zero.
  // Old handled_at values can be draft-save times. Only an explicit closed /
  // successful-send audit proves when completion happened; do not rewrite history.
  const completed = `LEFT JOIN (SELECT inbox_id,MIN(created_at) AS at FROM audit_events
  WHERE tenant_id=? AND created_at>=? AND ((event='inbox_handled' AND result='closed') OR (event='host_reply_detected' AND result IN ('host_reply_confirmed','host_reply_coverage_confirmed')) OR (event IN ('send_result','send_reconciled') AND result='sent'))
  GROUP BY inbox_id) completed ON completed.inbox_id=i.id`
  const median = (kind: 'opened' | 'handled') => {
    const expression = kind === 'opened' ? 'm.first_opened_at' : 'completed.at'
    const source = kind === 'opened' ? from : from.replace(' WHERE i.tenant_id', ` ${completed} WHERE i.tenant_id`)
    return db(env)
      .prepare(
        `SELECT CAST(ROUND(AVG(v)) AS INTEGER) AS medianMs,COALESCE(MAX(n),0) AS sample
   FROM (SELECT v,ROW_NUMBER() OVER (ORDER BY v) AS r,COUNT(*) OVER () AS n FROM (SELECT MAX(${expression}-m.notified_at,0) AS v ${source}
    AND NOT ${inboxNonQuestionSql('i')} AND m.notified_at IS NOT NULL AND ${expression} IS NOT NULL ${kind === 'handled' ? `AND ${HANDLED}` : ''}))
   WHERE r IN ((n+1)/2,(n+2)/2)`,
      )
      .bind(...(kind === 'opened' ? scope : [tenantId, since, ...scope]))
  }
  const [totals, opened, handled] = await db(env).batch<Record<string, number | null>>([
    db(env)
      .prepare(
        `SELECT COUNT(*) AS received,COALESCE(SUM(m.notified_at IS NOT NULL),0) AS notified,COALESCE(SUM(m.first_opened_at IS NOT NULL),0) AS opened,
   COALESCE(SUM(${HANDLED}),0) AS handled,COALESCE(SUM(${OPEN}),0) AS open,
   COALESCE(SUM(${OPEN} AND ${inboxHostReplySql(now)}),0) AS replyAwaitingConfirmation,COALESCE(SUM(${inboxActionOnlySql('i')}),0) AS actionOnly,COALESCE(SUM(${inboxNonQuestionSql('i')}),0) AS nonQuestion,
   COALESCE(SUM(${OPEN} AND COALESCE(m.notified_at,i.created_at)<=?),0) AS overdue,
   COALESCE(SUM(m.draft_saved_at IS NOT NULL AND m.draft_edit_permille=0),0) AS unchanged,
   COALESCE(SUM(m.draft_saved_at IS NOT NULL AND m.draft_edit_permille BETWEEN 1 AND ?),0) AS small,
   COALESCE(SUM(m.draft_saved_at IS NOT NULL AND m.draft_edit_permille>?),0) AS large,
   COALESCE(SUM(m.draft_saved_at IS NOT NULL AND m.draft_edit_permille IS NULL),0) AS noPreparedDraft,
   COALESCE(SUM(m.draft_saved_at IS NULL AND ${HANDLED}),0) AS notSaved ${from}`,
      )
      .bind(now - overdueAfterMinutes * 60000, SMALL_EDIT_MAX_PERMILLE, SMALL_EDIT_MAX_PERMILLE, ...scope),
    median('opened'),
    median('handled'),
  ])
  const row = totals.results[0],
    value = (r: typeof opened) => ({
      medianMs: r.results[0]?.medianMs ?? null,
      sample: Number(r.results[0]?.sample ?? 0),
    })
  if (!row) fail('metrics_unavailable', 503)
  const n = (key: string) => Number(row[key])
  return {
    days,
    since,
    overdueAfterMinutes,
    smallEditMaxPercent: SMALL_EDIT_MAX_PERMILLE / 10,
    counts: {
      received: n('received'),
      notified: n('notified'),
      opened: n('opened'),
      handled: n('handled'),
      open: n('open'),
      overdue: n('overdue'),
      nonQuestion: n('nonQuestion'),
      replyUndetected: n('open') - n('replyAwaitingConfirmation') - n('actionOnly'),
      actionOnly: n('actionOnly'),
      replyAwaitingConfirmation: n('replyAwaitingConfirmation'),
    },
    medians: { notifiedToOpened: value(opened), notifiedToHandled: value(handled) },
    edits: {
      unchanged: n('unchanged'),
      small: n('small'),
      large: n('large'),
      noPreparedDraft: n('noPreparedDraft'),
      notSaved: n('notSaved'),
    },
  }
}
