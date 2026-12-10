import { hash } from './crypto'
import { db, quota } from './db'
import { fail, type ManagedEnv, type Connection } from './types'
// The approved new-mail intake of one Gmail connection. runtimeScope() builds its
// window and caps from the owner-started beta settings.
export interface LiveScope {
  tenantId: string
  connectionId: string
  emailHash: string
  labelId: string
  after: number
  before: number
  // Original window end: an extension must not reset usage or the sync cursor.
  budgetBefore?: number
  maxMessages: number
  maxJevCalls: number
  // Legacy mailbox settings and counters remain readable for historical status.
  // Current LINE delivery reserves only the official account's monthly quota.
  maxNotifications: number
  countLineRetries?: true
  // Legacy reminder settings retained for compatibility; they cannot enable unanswered LINE reminders.
  reminderAfterMinutes?: number
  maxRemindersPerItem?: number
  beta: { runId: string; paused: boolean }
}
export function requireLiveConnection(scope: LiveScope, c: Connection): void {
  if (c.id !== scope.connectionId || c.tenant_id !== scope.tenantId || c.email_hash !== scope.emailHash)
    fail('live_review_mailbox_rejected', 403)
}
// Identity, run and window, not a config ID, define the budget, so pausing, reconnecting,
// relinking LINE or recreating a config cannot reset it.
export const liveScopeKey = (scope: LiveScope) =>
  hash(
    JSON.stringify([
      'beta-review-v1',
      scope.tenantId,
      scope.connectionId,
      scope.emailHash,
      scope.beta.runId,
      scope.after,
      scope.budgetBefore ?? scope.before,
    ]),
  )
// keep leaves that many units of the cap unused, for work that must not be starved.
export async function reserveLive(
  env: ManagedEnv,
  scope: LiveScope,
  metric: 'reads' | 'jev' | 'line',
  keep = 0,
): Promise<boolean> {
  if (scope.beta.paused || Date.now() < scope.after * 1000 || Date.now() >= scope.before * 1000) return false
  const limit =
    (metric === 'reads' ? scope.maxMessages : metric === 'jev' ? scope.maxJevCalls : scope.maxNotifications) - keep
  if (limit < 1) return false
  const row = await db(env)
    .prepare(
      `INSERT INTO live_review_budgets(scope_hash,metric,value) VALUES(?,?,1)
 ON CONFLICT(scope_hash,metric) DO UPDATE SET value=value+1 WHERE value<? RETURNING value`,
    )
    .bind(await liveScopeKey(scope), metric, limit)
    .first()
  return Boolean(row)
}

type LimitReason = 'intake' | 'daily_messages' | 'daily_chars' | 'daily_calls'
type DailyLimit = { metric: string; delta: number; limit: number; reason: LimitReason }

// Admission and increments share one D1 transaction, even when several mailboxes share the tenant quota.
async function reserveWork(
  env: ManagedEnv,
  tenant: string,
  daily: readonly DailyLimit[],
  scope: LiveScope | undefined,
  metric: 'reads' | 'jev',
): Promise<LimitReason | null> {
  const scopeHash = scope ? await liveScopeKey(scope) : null
  const now = Date.now()
  if (scope && (scope.beta.paused || now < scope.after * 1000 || now >= scope.before * 1000)) return 'intake'
  const bucket = new Date(now).toISOString().slice(0, 10)
  const checks: string[] = [],
    args: (string | number)[] = []
  if (scopeHash && scope) {
    checks.push(`WHEN COALESCE((SELECT value FROM live_review_budgets WHERE scope_hash=? AND metric=?),0)>=?
      THEN 'intake'`)
    args.push(scopeHash, metric, metric === 'reads' ? scope.maxMessages : scope.maxJevCalls)
  }
  for (const { metric, delta, limit, reason } of daily) {
    checks.push('WHEN COALESCE((SELECT value FROM usage WHERE tenant_id=? AND bucket=? AND metric=?),0)>? THEN ?')
    args.push(tenant, bucket, metric, limit - delta, reason)
  }
  const decision = `CASE ${checks.join(' ')} END`
  const database = db(env)
  const statements = [
    database.prepare(`SELECT ${decision} AS denied`).bind(...args),
    database
      .prepare(
        `WITH increments(metric,delta) AS (VALUES ${daily.map(() => '(?,?)').join(',')})
         INSERT INTO usage(tenant_id,bucket,metric,value)
         SELECT ?,?,metric,delta FROM increments WHERE (${decision}) IS NULL
         ON CONFLICT(tenant_id,bucket,metric) DO UPDATE SET value=usage.value+excluded.value`,
      )
      .bind(...daily.flatMap(({ metric, delta }) => [metric, delta]), tenant, bucket, ...args),
  ]
  if (scopeHash) {
    // changes() refers to the preceding usage write in this same transaction.
    statements.push(
      database
        .prepare(
          `INSERT INTO live_review_budgets(scope_hash,metric,value) SELECT ?,?,1 WHERE changes()>0
           ON CONFLICT(scope_hash,metric) DO UPDATE SET value=value+1`,
        )
        .bind(scopeHash, metric),
    )
  }
  const [result] = await database.batch<{ denied: LimitReason | null }>(statements)
  return result.results[0].denied
}

export async function reserveMailRead(env: ManagedEnv, tenant: string, scope?: LiveScope): Promise<void> {
  const denied = scope
    ? await reserveWork(
        env,
        tenant,
        [{ metric: 'messages', delta: 1, limit: 500, reason: 'daily_messages' }],
        scope,
        'reads',
      )
    : !(await quota(env, tenant, 'messages', 500)) && 'daily_messages'
  if (denied === 'intake') fail('live_review_limit_reached', 409)
  if (denied === 'daily_messages') fail('inbox_quota_exhausted', 503)
}

export function reserveJudgmentCall(
  env: ManagedEnv,
  tenant: string,
  chars: number,
  scope?: LiveScope,
): Promise<LimitReason | null> {
  return reserveWork(
    env,
    tenant,
    [
      { metric: 'ai_input_chars', delta: chars, limit: 2000000, reason: 'daily_chars' },
      { metric: 'jev_calls', delta: 1, limit: 200, reason: 'daily_calls' },
    ],
    scope,
    'jev',
  )
}

// One conversation may use AI judgment for this many new messages a day (UTC day, like the other
// daily limits). Beyond it a message is kept for a person to check without AI, so one guest cannot
// spend the organization's daily intake, AI, draft or monthly LINE allowance.
export const CONVERSATION_DAILY_JUDGMENTS = 10
export const CONVERSATION_DAILY_LIMIT_REASON = 'conversation_daily_limit'
// The Airbnb conversation when the notification proves it, otherwise the Gmail thread of this mailbox.
export async function conversationLimitKey(
  conversation: string | null,
  connectionId: string,
  gmailThreadId: string,
): Promise<string> {
  return conversation ?? hash(JSON.stringify(['gmail-thread-v1', connectionId, gmailThreadId]))
}
// True while the conversation is within today's allowance; counts this message.
export function reserveConversationJudgment(env: ManagedEnv, tenant: string, key: string): Promise<boolean> {
  return quota(env, tenant, `conversation:${key}`, CONVERSATION_DAILY_JUDGMENTS)
}
