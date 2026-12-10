import { z } from 'zod'
import { db, inbox, requireRole } from './db'
import { open, seal } from './crypto'
import { structuredViews } from './notification-structure'
import { deterministicBlock, instructionTripwire } from './safety'
import { fail, type Auth, type Content, type Inbox, type ManagedEnv } from './types'
import type { SharedWorkDto, SharedWorkResponseDto } from './ui-contracts'

export const SharedWorkInput = z
  .object({
    action: z.enum(['save', 'claim', 'release', 'handoff', 'complete']),
    expectedRevision: z.number().int().nonnegative(),
    note: z.string().max(1000).optional(),
    assigneeId: z.string().uuid().optional(),
  })
  .strict()
interface Row {
  tenant_id: string
  connection_id: string
  inbox_id: string
  state: SharedWorkDto['state']
  assignee_id: string | null
  note_cipher: string
  origin: SharedWorkDto['origin']
  revision: number
  updated_by: string | null
  updated_at: number
  mutation_id: string
}
const aad = (i: Pick<Inbox, 'tenant_id' | 'id'>) => `shared-work:${i.tenant_id}:${i.id}`
const memberSql = (tenant: string) =>
  `EXISTS(SELECT 1 FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=${tenant} AND m.user_id=? AND m.role IN ('owner','reviewer') AND t.status='active')`
const row = (env: ManagedEnv, item: Pick<Inbox, 'tenant_id' | 'id'>) =>
  db(env)
    .prepare('SELECT * FROM inbox_shared_work WHERE tenant_id=? AND inbox_id=?')
    .bind(item.tenant_id, item.id)
    .first<Row>()
export function sharedWorkPendingSql(alias = 'inbox') {
  return `EXISTS(SELECT 1 FROM inbox_shared_work sw WHERE sw.tenant_id=${alias}.tenant_id AND sw.inbox_id=${alias}.id AND sw.state<>'done')`
}
export async function sharedWorkDto(
  env: ManagedEnv,
  item: Inbox,
  role: Auth['role'] = 'viewer',
): Promise<SharedWorkDto | null> {
  const r = await row(env, item)
  if (!r || item.expires_at <= Date.now()) return null
  const assignee = r.assignee_id
    ? await db(env)
        .prepare(
          "SELECT u.email_cipher,m.role FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=? AND m.user_id=? AND m.role IN ('owner','reviewer')",
        )
        .bind(item.tenant_id, r.assignee_id)
        .first<{ email_cipher: string; role: string }>()
    : null
  let assigneeLabel: string | null = null
  if (r.assignee_id)
    assigneeLabel = assignee
      ? role === 'owner'
        ? String(await open(env, `user:${r.assignee_id}`, assignee.email_cipher))
        : 'メンバー ' + r.assignee_id.slice(0, 8)
      : '担当者の所属を確認してください'
  return {
    state: r.state,
    assigneeId: r.assignee_id,
    assigneeLabel,
    note: String(await open(env, aad(item), r.note_cipher)),
    origin: r.origin,
    revision: r.revision,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
  }
}
export async function sharedWorkResponse(env: ManagedEnv, auth: Auth, item: Inbox): Promise<SharedWorkResponseDto> {
  if (item.expires_at <= Date.now()) fail('inbox_not_found', 404)
  const members = await db(env)
    .prepare(
      "SELECT m.user_id,m.role,u.email_cipher FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=? AND m.role IN ('owner','reviewer') ORDER BY m.user_id LIMIT 100",
    )
    .bind(auth.tenantId)
    .all<{ user_id: string; role: 'owner' | 'reviewer'; email_cipher: string }>()
  return {
    work: await sharedWorkDto(env, item, auth.role),
    members: await Promise.all(
      members.results.map(async m => ({
        userId: m.user_id,
        role: m.role,
        label:
          auth.role === 'owner'
            ? String(await open(env, `user:${m.user_id}`, m.email_cipher))
            : 'メンバー ' + m.user_id.slice(0, 8),
      })),
    ),
  }
}
// This is a review candidate, never proof that a document was submitted or checked.
export function submissionReviewCandidate(
  item: Pick<Inbox, 'reason' | 'status' | 'urgent'>,
  content: Content,
): boolean {
  if (
    item.reason !== 'no_request_detected' ||
    !['review', 'draft_only'].includes(item.status) ||
    item.urgent ||
    !content.authenticated
  )
    return false
  const v = structuredViews(content.body, content.structure)
  if (!v.verified || !v.automationReady || deterministicBlock(v.tripwireText) || instructionTripwire(v.tripwireText))
    return false
  const text = v.guestText.normalize('NFKC')
  // Quoted instructions cannot establish a current guest-side follow-through task.
  if (/[「」『』“”"<>]|(?:^|\n)\s*>|(?:you (?:said|wrote)|ホスト.*(?:言|書)|引用)/iu.test(text)) return false
  return /本人確認|宿泊者(?:名簿|登録|情報)|(?:身分|身份|身分證|身份证|身分証)|パスポート|护照|護照|여권|신분증|숙박자|\b(?:passport|identity|identification|ID\s*(?:card|form|document)|guest\s*(?:registration|register|details|information)|registration\s*form)\b/iu.test(
    text,
  )
}
export async function initialSharedWorkStatements(
  env: ManagedEnv,
  item: Inbox,
  content: Content,
): Promise<D1PreparedStatement[]> {
  if (!submissionReviewCandidate(item, content)) return []
  const now = Date.now(),
    mutation = crypto.randomUUID()
  const create = db(env)
    .prepare(
      `INSERT INTO inbox_shared_work(tenant_id,connection_id,inbox_id,state,assignee_id,note_cipher,origin,revision,updated_by,updated_at,mutation_id)
    SELECT tenant_id,connection_id,id,'pending',NULL,?,'submission_review',1,NULL,?,? FROM inbox
    WHERE tenant_id=? AND id=? AND status IN ('review','draft_only') AND reason='no_request_detected' AND content_cipher IS ? AND expires_at>?
    ON CONFLICT(tenant_id,inbox_id) DO NOTHING`,
    )
    .bind(
      await seal(env, aad(item), '提出物の確認が必要か確認してください。'),
      now,
      mutation,
      item.tenant_id,
      item.id,
      item.content_cipher,
      now,
    )
  return [
    create,
    db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,result,created_at) SELECT ?,tenant_id,connection_id,inbox_id,'shared_work_created','system:submission-review','pending',? FROM inbox_shared_work WHERE tenant_id=? AND inbox_id=? AND mutation_id=?`,
      )
      .bind(crypto.randomUUID(), now, item.tenant_id, item.id, mutation),
  ]
}
export async function mutateSharedWork(env: ManagedEnv, auth: Auth, id: string, raw: unknown) {
  requireRole(auth, ['owner', 'reviewer'])
  const input = SharedWorkInput.parse(raw),
    item = await inbox(env, auth.tenantId, id),
    previous = await row(env, item),
    now = Date.now()
  if (!['review', 'draft_only', 'auto_ready'].includes(item.status) || item.expires_at <= now)
    fail('shared_work_locked', 409)
  if ((previous?.revision ?? 0) !== input.expectedRevision) fail('shared_work_conflict', 409)
  let state = previous?.state ?? 'pending',
    assignee = previous?.assignee_id ?? null
  if (input.action === 'claim') {
    if (assignee && assignee !== auth.userId && ['in_progress', 'handoff'].includes(state))
      fail('shared_work_assigned', 409)
    state = 'in_progress'
    assignee = auth.userId
  } else if (input.action === 'release') {
    state = 'pending'
    assignee = null
  } else if (input.action === 'handoff') {
    if (!input.assigneeId || input.assigneeId === auth.userId) fail('shared_work_assignee_invalid', 400)
    state = 'handoff'
    assignee = input.assigneeId
  } else if (input.action === 'complete') {
    if (state === 'handoff' || (assignee && assignee !== auth.userId)) fail('shared_work_assigned', 409)
    state = 'done'
  } else if (state === 'done') {
    state = 'pending'
    assignee = null
  }
  if (
    assignee &&
    !(await db(env)
      .prepare("SELECT 1 FROM memberships WHERE tenant_id=? AND user_id=? AND role IN ('owner','reviewer')")
      .bind(auth.tenantId, assignee)
      .first())
  )
    fail('shared_work_assignee_invalid', 409)
  const note = input.note ?? (previous ? String(await open(env, aad(item), previous.note_cipher)) : '')
  const mutation = crypto.randomUUID(),
    cipher = await seal(env, aad(item), note),
    revision = input.expectedRevision + 1
  const writable = `EXISTS(SELECT 1 FROM inbox i WHERE i.tenant_id=? AND i.id=? AND i.status IN ('review','draft_only','auto_ready') AND i.expires_at>?) AND ${memberSql('inbox_shared_work.tenant_id')} AND (? IS NULL OR EXISTS(SELECT 1 FROM memberships am WHERE am.tenant_id=inbox_shared_work.tenant_id AND am.user_id=? AND am.role IN ('owner','reviewer')))`
  const write = previous
    ? db(env)
        .prepare(
          `UPDATE inbox_shared_work SET state=?,assignee_id=?,note_cipher=?,revision=?,updated_by=?,updated_at=?,mutation_id=? WHERE tenant_id=? AND inbox_id=? AND revision=? AND ${writable}`,
        )
        .bind(
          state,
          assignee,
          cipher,
          revision,
          auth.userId,
          now,
          mutation,
          auth.tenantId,
          id,
          input.expectedRevision,
          auth.tenantId,
          id,
          now,
          auth.userId,
          assignee,
          assignee,
        )
    : db(env)
        .prepare(
          `INSERT INTO inbox_shared_work(tenant_id,connection_id,inbox_id,state,assignee_id,note_cipher,origin,revision,updated_by,updated_at,mutation_id)
    SELECT i.tenant_id,i.connection_id,i.id,?,?,?,'manual',1,?,?,? FROM inbox i WHERE i.tenant_id=? AND i.id=? AND i.status IN ('review','draft_only','auto_ready') AND i.expires_at>? AND ${memberSql('i.tenant_id')} AND (? IS NULL OR EXISTS(SELECT 1 FROM memberships am WHERE am.tenant_id=i.tenant_id AND am.user_id=? AND am.role IN ('owner','reviewer'))) ON CONFLICT DO NOTHING`,
        )
        .bind(
          state,
          assignee,
          cipher,
          auth.userId,
          now,
          mutation,
          auth.tenantId,
          id,
          now,
          auth.userId,
          assignee,
          assignee,
        )
  const result = await db(env).batch([
    write,
    db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,result,decision_json,created_at)
    SELECT ?,tenant_id,connection_id,inbox_id,'shared_work_updated',?,?,?,? FROM inbox_shared_work WHERE tenant_id=? AND inbox_id=? AND mutation_id=?`,
      )
      .bind(
        crypto.randomUUID(),
        auth.userId,
        input.action,
        JSON.stringify({ from: previous?.state ?? null, to: state, assigneeId: assignee, revision }),
        now,
        auth.tenantId,
        id,
        mutation,
      ),
  ])
  if (result[0].meta.changes !== 1) fail('shared_work_conflict', 409)
  return sharedWorkResponse(env, auth, await inbox(env, auth.tenantId, id))
}
// Use this predicate in the SAME UPDATE that closes the inquiry. A task added or
// changed since the user's confirmation prevents that UPDATE from winning.
export function sharedWorkHandledGuard(expectedRevision?: number, confirm = false) {
  if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0))
    fail('shared_work_conflict', 409)
  return `(NOT EXISTS(SELECT 1 FROM inbox_shared_work sw WHERE sw.tenant_id=inbox.tenant_id AND sw.inbox_id=inbox.id AND sw.state<>'done') OR ${confirm && expectedRevision !== undefined ? `EXISTS(SELECT 1 FROM inbox_shared_work sw WHERE sw.tenant_id=inbox.tenant_id AND sw.inbox_id=inbox.id AND sw.revision=${expectedRevision})` : '0'})`
}
export async function sharedWorkHandledStatements(
  env: ManagedEnv,
  item: Inbox,
  auth: Auth,
  expectedRevision?: number,
  confirm = false,
  winningAuditId?: string,
) {
  if (!confirm || expectedRevision === undefined) return []
  const previous = await row(env, item)
  if (!previous) {
    if (expectedRevision !== 0) fail('shared_work_conflict', 409)
    return []
  }
  if (previous.state === 'done') return []
  if (
    previous.revision !== expectedRevision ||
    previous.state === 'handoff' ||
    (previous.assignee_id && previous.assignee_id !== auth.userId)
  )
    fail('shared_work_conflict', 409)
  const mutation = crypto.randomUUID(),
    now = Date.now()
  return [
    db(env)
      .prepare(
        `UPDATE inbox_shared_work SET state='done',revision=revision+1,updated_by=?,updated_at=?,mutation_id=?
    WHERE tenant_id=? AND inbox_id=? AND revision=? AND EXISTS(SELECT 1 FROM inbox i WHERE i.tenant_id=inbox_shared_work.tenant_id AND i.id=inbox_shared_work.inbox_id AND i.status='closed' AND i.reason='human_marked_handled') ${winningAuditId ? 'AND EXISTS(SELECT 1 FROM audit_events WHERE id=?)' : ''}`,
      )
      .bind(
        auth.userId,
        now,
        mutation,
        item.tenant_id,
        item.id,
        expectedRevision,
        ...(winningAuditId ? [winningAuditId] : []),
      ),
    db(env)
      .prepare(
        `INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,result,decision_json,created_at)
    SELECT ?,tenant_id,connection_id,inbox_id,'shared_work_updated',?,'complete',?,? FROM inbox_shared_work WHERE tenant_id=? AND inbox_id=? AND mutation_id=?`,
      )
      .bind(
        crypto.randomUUID(),
        auth.userId,
        JSON.stringify({
          from: previous.state,
          to: 'done',
          assigneeId: previous.assignee_id,
          revision: expectedRevision + 1,
        }),
        now,
        item.tenant_id,
        item.id,
        mutation,
      ),
  ]
}
