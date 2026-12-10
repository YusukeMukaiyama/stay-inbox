import { z } from 'zod'
import {
  inboxWorkSql,
  inboxNonQuestionSql,
  inboxHostReplySql,
  inboxActionOnlySql,
  inboxConversationKeySql,
} from './inbox-work'
import { db } from './db'
import { intakeLineStatus, tenantIntakeState } from './mailbox-intake-state'
import type { Auth, ManagedEnv } from './types'
import type { StatusDto } from './ui-contracts'
import { tenantLineAccount, notificationMonth } from './notification-settings'

// The answer to "is it working, and until when?" for every member of the organization.
// Fixed states and counts only: no addresses, recipients, tokens or guest text.
export async function intakeStatus(env: ManagedEnv, auth: Auth): Promise<StatusDto> {
  const now = Date.now()
  const [state, open] = await Promise.all([
    tenantIntakeState(env, auth.tenantId, now),
    db(env)
      .prepare(
        `SELECT COALESCE(SUM(${inboxWorkSql('i')}),0) AS open,COUNT(DISTINCT CASE WHEN ${inboxWorkSql('i')} THEN ${inboxConversationKeySql(now)} END) AS openConversations,COALESCE(SUM(urgent=1 AND (${inboxWorkSql('i')})),0) AS urgent,COALESCE(SUM(status='draft_only' AND (${inboxWorkSql('i')})),0) AS drafts,COALESCE(SUM(${inboxNonQuestionSql('i')}),0) AS nonQuestion,COALESCE(SUM((${inboxWorkSql('i')}) AND ${inboxHostReplySql(now)}),0) AS replyAwaitingConfirmation,COALESCE(SUM(${inboxActionOnlySql('i')}),0) AS actionOnly
       FROM inbox i WHERE i.tenant_id=? AND i.expires_at>?`,
      )
      .bind(auth.tenantId, now)
      .first<StatusDto['inbox']>(),
  ])
  const inbox = open ?? { open: 0, urgent: 0, drafts: 0, replyAwaitingConfirmation: 0, actionOnly: 0 }
  inbox.replyUndetected = inbox.open - (inbox.replyAwaitingConfirmation ?? 0) - (inbox.actionOnly ?? 0)
  const { canReceiveMail, intake, gmail, mailboxCounts, startedAt, endsAt, usage, limits } = state
  const { line, notificationRouting } = await intakeLineStatus(env, auth.tenantId, canReceiveMail, now)
  return {
    checkedAt: now,
    intake,
    gmail,
    mailboxCounts,
    startedAt,
    endsAt,
    usage,
    limits,
    line,
    notificationRouting,
    inbox,
  }
}

// The LINE Official Account's own monthly count (shared by every recipient). Read-only,
// owner-only and best effort: a slow or failed answer only hides the figure.
export async function lineMonthlyUsage(env: ManagedEnv, tenantId: string): Promise<StatusDto['lineMonth']> {
  const account = await tenantLineAccount(env, tenantId)
  if (!account) return null
  const measured = await lineProviderMonthlyUsage(account.accessToken)
  const local = await db(env)
    .prepare('SELECT used FROM notification_months WHERE account_key=? AND month=?')
    .bind(account.account_key, notificationMonth())
    .first<{ used: number }>()
  return measured
    ? { ...measured, used: Math.max(measured.used, local?.used ?? 0) }
    : local
      ? { used: local.used, limit: null }
      : null
}

export async function lineProviderMonthlyUsage(accessToken: string): Promise<StatusDto['lineMonth']> {
  if (!accessToken) return null
  const get = async <T>(path: string, schema: z.ZodType<T>): Promise<T | null> => {
    try {
      const response = await fetch('https://api.line.me/v2/bot/message/' + path, {
        headers: { authorization: 'Bearer ' + accessToken },
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      const parsed = schema.safeParse(await response.json())
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  const [quota, consumption] = await Promise.all([
    get('quota', z.object({ type: z.enum(['none', 'limited']), value: z.number().int().nonnegative().optional() })),
    get('quota/consumption', z.object({ totalUsage: z.number().int().nonnegative() })),
  ])
  if (!quota || !consumption) return null
  return { used: consumption.totalUsage, limit: quota.type === 'limited' ? (quota.value ?? null) : null }
}
