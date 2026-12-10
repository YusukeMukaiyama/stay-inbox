import { dailyAuditList, dailyAuditDetail, updateAuditFinding } from './daily-audit-store'
import { questionsOnlyLine, referenceRepliesEnabled } from './guest-line-policy'
import { sharedWorkDto, sharedWorkResponse, mutateSharedWork } from './shared-work'
import { z } from 'zod'
import { referenceReview, confirmReference } from './reference-review'
import { storedQuestionAnnotationKind } from './question-annotations'
import { isOperator, requireOperator, createCustomer, setupStatus, approveSetup } from './assisted-setup'
import { listingId, sheetSource, stageSheetImport, publishSheetImport } from './sheets-import'
import { readJsonLimited } from '../http'
import { authenticate, beginOAuth, logout, remainingSessionCookie } from './auth'
import { inboxAad, open, seal, hash } from './crypto'
import { parseFaqCsv } from './csv'
import { audit, auditStatement, connection, db, faqs, inbox, property, requireRole } from './db'
import { deterministicBlock } from './safety'
import { templateDraftOptions } from './template-drafts'
import { EvaluationInput, evaluationSnapshot, saveInboxEvaluation } from './inbox-evaluation'
import { evaluationSummary } from './evaluation-summary'
import { liveReviewStatus } from './live-status'
import { readiness } from './readiness'
import { intakeStatus, lineMonthlyUsage } from './intake-status'
import { inviteMember, listMemberInvitations, revokeMemberInvitation } from './member-invitations'
import { notificationApi } from './notification-settings'
import { uatSheetStatus, uatSheetCoordinator } from './uat-sheets'
import { BETA_REMINDER_AFTER_MINUTES, betaEnabled, betaMailboxStatus, BetaOperation } from './beta-mailbox'
import { inquiryNotificationCard } from './line-notifications'
import { cardTexts } from './line-presentation'
import { faqCategoryLookup, inboxFocus, type FaqCategoryLookup } from './review-focus'
import { recordOpened, responseSummary, FOLLOW_UP_AFTER_MINUTES } from './response-metrics'
import { inquiryReading } from './inquiry-reading'
import { replyEvidence, type ReplyEvidenceCache } from './reply-evidence'
import { PUSH_STALE_SQL, WATCH_RENEWAL_STALE_MS } from './push-health'
import {
  autoReleased,
  ContentSchema,
  FactsSchema,
  FaqSchema,
  Mode,
  Role,
  fail,
  rpcOutcome,
  sendReleased,
  type Connection,
  type Inbox,
  type ManagedEnv,
  type Property,
} from './types'
import { inquiryParts } from './reply-support'
import { structuredViews } from './notification-structure'
import { conversationContext } from './conversation-context'
import { hostReplyCandidate } from './host-replies'
import { airbnbConversation } from './host-reply-matching'
import { inboxWork, inboxWorkSql, InboxFilter } from './inbox-work'
import { hostFaqReview, checkHostFaqSource, HostFaqSource } from './host-faq-review'
import { unchangedFaqEvidence } from './host-faq-evidence'
import { inboxInquiryBrief } from './inquiry-brief'
import type {
  MeDto,
  MemberDto,
  ConnectionDto,
  FactsResponseDto,
  FaqsResponseDto,
  InboxDto,
  AuditDto,
  OperationsDto,
  InboxMetricsDto,
  LinePreviewDto,
  StatusDto,
} from './ui-contracts'

const Id = z.string().uuid()
async function json(request: Request) {
  return readJsonLimited(request, 160000)
}
// `focus` adds fixed labels derived from this item's stored judgment; one category lookup per page.
const inboxDto = async (
  env: ManagedEnv,
  i: Inbox,
  categories: FaqCategoryLookup = faqCategoryLookup(env, i.tenant_id),
  evidenceCache: ReplyEvidenceCache = new Map(),
  role: 'owner' | 'reviewer' | 'viewer' = 'viewer',
): Promise<InboxDto> => {
  const content = i.content_cipher ? ContentSchema.parse(await open(env, inboxAad(i), i.content_cipher)) : null
  const views = content && structuredViews(content.body, content.structure)
  const resolutionParts = content?.faqResolution?.pendingParts.length && views ? inquiryParts(views) : []
  const resolution = content?.faqResolution
    ? {
        ...content.faqResolution,
        questions: content.faqResolution.pendingParts.map(
          index => resolutionParts[index] ?? '問い合わせ全体を確認してください。',
        ),
      }
    : null
  const [candidate, annotation, focus, evidence, sharedWork] = await Promise.all([
    hostReplyCandidate(env, i),
    content ? storedQuestionAnnotationKind(env, i, content) : null,
    inboxFocus(i, categories, content ?? undefined),
    content ? replyEvidence(env, i, content, evidenceCache) : null,
    sharedWorkDto(env, i, role),
  ])
  const visibleContent = content ? { ...content } : null
  // The encrypted intermediate draft is for the verifier only.
  if (visibleContent) delete visibleContent.referenceDraft
  const dto: InboxDto = {
    reference: await referenceReview(env, i),
    ...(content?.predictionReference?.failure === 'quota_exhausted' ||
    content?.predictionReference?.failure === 'timeout'
      ? { referenceFailure: content.predictionReference.failure }
      : {}),
    hostReplyCandidate: candidate,
    sharedWork,
    resolution,
    sourceReviewRequired: views?.issues.includes('translation_order_unconfirmed') ?? false,
    brief: await inboxInquiryBrief(i, categories, content ?? undefined, 3, annotation),
    id: i.id,
    propertyId: i.property_id,
    suggestedListingId: i.suggested_listing_id,
    status: i.status,
    reason: i.reason,
    urgent: i.urgent === 1,
    createdAt: i.created_at,
    content: visibleContent
      ? {
          ...visibleContent,
          ...(visibleContent.draftSource === 'provisional'
            ? {
                provisionalKind:
                  visibleContent.pendingReply && visibleContent.pendingReply.version !== 'pending-reply-v1'
                    ? ('proposal' as const)
                    : ('holding' as const),
              }
            : {}),
        }
      : null,
    focus,
    reading: content ? inquiryReading(content) : null,
    evidence,
  }
  const conversation = content && i.property_id && views?.verified ? await airbnbConversation(content) : null
  dto.conversation = conversation
    ? {
        key: await hash(JSON.stringify([i.tenant_id, i.property_id, conversation])),
        mailboxKey: await hash(i.connection_id),
      }
    : null
  dto.work = inboxWork(dto)
  return dto
}
// Only owners manage the mailbox; other members see that a mailbox is connected, not its address.
function maskedFor(auth: { role: string }, email: string): string {
  if (auth.role === 'owner') return email
  const [local, domain] = email.split('@')
  return local.slice(0, 1) + '***@' + domain
}
function configVersion(env: ManagedEnv, p: Property) {
  // Unique immutable revision reservation makes concurrent edits fail atomically with the batch.
  return db(env)
    .prepare('INSERT INTO config_versions(tenant_id,property_id,revision,created_at) VALUES(?,?,?,?)')
    .bind(p.tenant_id, p.id, p.config_revision + 1, Date.now())
}
export async function managedApi(request: Request, env: ManagedEnv): Promise<Response> {
  const url = new URL(request.url),
    path = url.pathname,
    method = request.method,
    auth = await authenticate(
      request,
      env,
      !['GET', 'HEAD'].includes(method),
      path === '/api/tenant' && method === 'DELETE',
    )
  const ok = (value: unknown) => Response.json(value)
  const notificationResponse = await notificationApi(request, env, auth)
  if (notificationResponse) return notificationResponse
  if (path === '/api/me' && method === 'GET') {
    const [organizations, setup, operator, sessionCookie] = await Promise.all([
      db(env)
        .prepare(
          "SELECT t.id,t.name,m.role FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.user_id=? AND t.status='active' ORDER BY t.id",
        )
        .bind(auth.userId)
        .all<{ id: string; name: string; role: Role }>(),
      auth.role === 'owner' ? setupStatus(env, auth) : null,
      isOperator(env, auth.userId),
      remainingSessionCookie(request, env, auth),
    ])
    const started = setup?.assisted
      ? await db(env)
          .prepare('SELECT 1 FROM mailbox_settings WHERE tenant_id=? AND run_id IS NOT NULL LIMIT 1')
          .bind(auth.tenantId)
          .first()
      : null
    const response = ok({
      setupRequired: !!setup?.assisted && (!started || setup.properties.some(p => !p.confirmed)),
      tenantId: auth.tenantId,
      userId: auth.userId,
      role: auth.role,
      csrf: auth.csrf,
      organizations: organizations.results,
      sendEnabled: sendReleased(env),
      autoReleased: autoReleased(env),
      draftsEnabled: env.EXCEPTION_DRAFTS_ENABLED === 'true',
      betaEnabled: betaEnabled(env),
      questionsOnlyLine: questionsOnlyLine(env),
      referenceRepliesAlpha: referenceRepliesEnabled(env),
      operator,
    } satisfies MeDto)
    response.headers.set('set-cookie', sessionCookie)
    return response
  }
  if (path === '/api/daily-audits' && method === 'GET') return ok(await dailyAuditList(env, auth))
  const auditRun = path.match(/^\/api\/daily-audits\/([A-Za-z0-9_-]{43})$/)
  if (auditRun && method === 'GET') return ok(await dailyAuditDetail(env, auth, auditRun[1]))
  const finding = path.match(/^\/api\/daily-audit-findings\/([A-Za-z0-9_-]{43})$/)
  if (finding && method === 'PUT') return ok(await updateAuditFinding(env, auth, finding[1], await json(request)))
  if (path === '/api/setup' && method === 'GET') return ok(await setupStatus(env, auth))
  if (path === '/api/setup/confirm' && method === 'POST') return ok(await approveSetup(env, auth, await json(request)))
  if (path === '/api/admin/customers') {
    await requireOperator(env, auth)
    if (method === 'POST') return ok(await createCustomer(env, auth, await json(request)))
    if (method === 'GET') {
      const rows = await db(env)
        .prepare(
          `SELECT t.id,t.name,i.email_hash,i.email_cipher,i.expires_at,i.claimed_user_id FROM tenants t JOIN memberships m ON m.tenant_id=t.id AND m.user_id=? JOIN customer_invitations i ON i.tenant_id=t.id WHERE t.status='active' ORDER BY t.created_at DESC LIMIT 200`,
        )
        .bind(auth.userId)
        .all<{
          id: string
          name: string
          email_hash: string
          email_cipher: string
          expires_at: number
          claimed_user_id: string | null
        }>()
      return ok(
        await Promise.all(
          rows.results.map(async r => ({
            id: r.id,
            name: r.name,
            ownerEmail: await open(env, `invitation:${r.id}:${r.email_hash}`, r.email_cipher),
            expiresAt: r.expires_at,
            claimed: !!r.claimed_user_id,
          })),
        ),
      )
    }
  }
  const invitePath = path.match(/^\/api\/admin\/customers\/([^/]+)\/invitation$/)
  if (invitePath && ['POST', 'PUT', 'DELETE'].includes(method)) {
    await requireOperator(env, auth)
    const tenantId = Id.parse(invitePath[1]),
      body = await json(request)
    if (
      !(await db(env)
        .prepare("SELECT 1 FROM memberships WHERE tenant_id=? AND user_id=? AND role='owner'")
        .bind(tenantId, auth.userId)
        .first())
    )
      fail('forbidden', 403)
    if (method !== 'POST') {
      const current = await db(env)
        .prepare('SELECT email_hash FROM customer_invitations WHERE tenant_id=? AND claimed_user_id IS NULL')
        .bind(tenantId)
        .first<{ email_hash: string }>()
      if (!current) fail('invitation_already_claimed', 409)
      if (method === 'PUT') {
        const { ownerEmail } = z
            .object({ ownerEmail: z.email().transform(s => s.toLowerCase()) })
            .strict()
            .parse(body),
          emailHash = await hash(ownerEmail)
        await db(env)
          .prepare(
            'UPDATE customer_invitations SET email_hash=?,email_cipher=?,expires_at=? WHERE tenant_id=? AND claimed_user_id IS NULL',
          )
          .bind(
            emailHash,
            await seal(env, `invitation:${tenantId}:${emailHash}`, ownerEmail),
            Date.now() + 14 * 86400000,
            tenantId,
          )
          .run()
      } else {
        z.object({}).strict().parse(body)
        await db(env)
          .prepare('UPDATE customer_invitations SET expires_at=0 WHERE tenant_id=? AND claimed_user_id IS NULL')
          .bind(tenantId)
          .run()
      }
      await audit(env, {
        tenantId,
        event: method === 'PUT' ? 'customer_invitation_changed' : 'customer_invitation_cancelled',
        actorId: auth.userId,
        result: 'pending',
      })
      return ok({ changed: true })
    }
    z.object({}).strict().parse(body)
    await db(env)
      .prepare('UPDATE customer_invitations SET expires_at=? WHERE tenant_id=? AND claimed_user_id IS NULL')
      .bind(Date.now() + 14 * 86400000, tenantId)
      .run()
    return ok({ renewed: true })
  }
  if (path === '/api/uat-sheet/connect' && method === 'POST') {
    z.object({})
      .strict()
      .parse(await json(request))
    const response = await beginOAuth(request, env, 'uat-sheet', auth)
    return Response.json(
      { authorizationUrl: response.headers.get('location') },
      {
        headers: { 'set-cookie': response.headers.get('set-cookie') ?? '' },
      },
    )
  }
  if (path === '/api/uat-sheet' || path === '/api/uat-sheet/sync') {
    requireRole(auth, ['owner'])
    await requireOperator(env, auth)
    if (path === '/api/uat-sheet' && method === 'GET') return ok(await uatSheetStatus(env, auth))
    if ((path === '/api/uat-sheet' && method === 'DELETE') || (path.endsWith('/sync') && method === 'POST')) {
      z.object({})
        .strict()
        .parse(await json(request))
      rpcOutcome(
        await uatSheetCoordinator(env, auth.tenantId).configureUatSheet(auth, method === 'DELETE' ? 'stop' : 'sync'),
      )
      return ok(method === 'DELETE' ? { stopped: true } : await uatSheetStatus(env, auth))
    }
  }
  if (path === '/api/sheets/connect' && method === 'POST') {
    const response = await beginOAuth(request, env, 'sheets', auth)
    return Response.json(
      { authorizationUrl: response.headers.get('location') },
      { headers: { 'set-cookie': response.headers.get('set-cookie') ?? '' } },
    )
  }
  if (path === '/api/sheets/connection') {
    requireRole(auth, ['owner'])
    if (method === 'GET')
      return ok({
        connected: !!(await db(env)
          .prepare('SELECT 1 FROM sheets_connections WHERE tenant_id=? AND user_id=?')
          .bind(auth.tenantId, auth.userId)
          .first()),
      })
    if (method === 'DELETE') {
      z.object({})
        .strict()
        .parse(await json(request))
      await db(env)
        .prepare('DELETE FROM sheets_connections WHERE tenant_id=? AND user_id=?')
        .bind(auth.tenantId, auth.userId)
        .run()
      return ok({ disconnected: true })
    }
  }
  const importPath = path.match(/^\/api\/properties\/([^/]+)\/sheets(?:\/(preview|publish))?$/)
  if (importPath) {
    requireRole(auth, ['owner'])
    const id = Id.parse(importPath[1])
    if (!importPath[2] && method === 'GET') return ok(await sheetSource(env, auth, id))
    if (importPath[2] === 'preview' && method === 'POST')
      return ok(await stageSheetImport(env, auth, id, await json(request)))
    if (importPath[2] === 'publish' && method === 'POST')
      return ok(await publishSheetImport(env, auth, id, await json(request)))
  }
  if (path === '/api/logout' && method === 'POST') return logout(env, auth)
  if (path === '/api/live-review' && method === 'GET') {
    requireRole(auth, ['owner'])
    return ok(await liveReviewStatus(env, auth.tenantId))
  }
  if (path === '/api/status' && method === 'GET') {
    const [status, lineMonth] = await Promise.all([
      intakeStatus(env, auth),
      auth.role === 'owner' ? lineMonthlyUsage(env, auth.tenantId) : Promise.resolve(undefined),
    ])
    return ok({ ...status, ...(auth.role === 'owner' ? { lineMonth } : {}) } satisfies StatusDto)
  }
  if (path === '/api/readiness' && method === 'GET') {
    requireRole(auth, ['owner'])
    return ok(await readiness(env, auth.tenantId))
  }
  if (path === '/api/beta/mailboxes' && method === 'GET') {
    requireRole(auth, ['owner'])
    if (!betaEnabled(env)) return ok([])
    const cs = await db(env)
      .prepare('SELECT * FROM connections WHERE tenant_id=? ORDER BY created_at,id')
      .bind(auth.tenantId)
      .all<Connection>()
    return ok(await Promise.all(cs.results.map(c => betaMailboxStatus(env, c))))
  }
  const betaPath = path.match(/^\/api\/beta\/mailboxes\/([^/]+)$/)
  const coveragePath = path.match(/^\/api\/beta\/mailboxes\/([^/]+)\/coverage$/)
  if (coveragePath && method === 'POST') {
    requireRole(auth, ['owner'])
    z.object({})
      .strict()
      .parse(await json(request))
    const c = await connection(env, Id.parse(coveragePath[1]), auth.tenantId),
      result = await env.MAILBOX.getByName(c.id, { locationHint: 'apac-ne' }).checkCoverage(auth, c.id)
    rpcOutcome(result)
    return ok(result.coverage)
  }
  if (betaPath && method === 'POST') {
    requireRole(auth, ['owner'])
    if (!betaEnabled(env)) fail('beta_not_enabled', 409)
    const c = await connection(env, Id.parse(betaPath[1]), auth.tenantId),
      input = BetaOperation.parse(await json(request))
    const result = await env.MAILBOX.getByName(c.id, { locationHint: 'apac-ne' }).configureBeta(auth, c.id, input)
    rpcOutcome(result)
    return ok(await betaMailboxStatus(env, c))
  }
  const syncPath = path.match(/^\/api\/gmail\/([^/]+)\/sync$/)
  if (syncPath && method === 'POST') {
    requireRole(auth, ['owner'])
    z.object({})
      .strict()
      .parse(await json(request))
    const c = await connection(env, Id.parse(syncPath[1]), auth.tenantId)
    rpcOutcome(await env.MAILBOX.getByName(c.id, { locationHint: 'apac-ne' }).syncRequested(auth, c.id))
    return ok({ checked: true })
  }
  if (path === '/api/operations' && method === 'GET') {
    requireRole(auth, ['owner'])
    const now = Date.now()
    const [connections, inbox, usage] = await Promise.all([
      db(env)
        .prepare(
          `SELECT COALESCE(SUM(status='active'),0) AS active,COALESCE(SUM(status='degraded'),0) AS degraded,
        COALESCE(SUM(status='reconnect_required'),0) AS reconnectRequired,
        COALESCE(SUM(status IN ('active','degraded') AND (watch_expires_at IS NULL OR watch_expires_at<?)),0) AS watchExpiring,
        COALESCE(SUM(${PUSH_STALE_SQL}),0) AS syncStale
        FROM connections WHERE tenant_id=?`,
        )
        .bind(now + 86400000, now, now - WATCH_RENEWAL_STALE_MS, auth.tenantId)
        .first<OperationsDto['connections']>(),
      db(env)
        .prepare(
          `SELECT COALESCE(SUM(urgent=1 AND status IN ('review','draft_only')),0) AS urgentReviews,
        COALESCE(SUM(status IN ('sending','send_unknown')),0) AS sendUnknown,
        MIN(CASE WHEN ${inboxWorkSql()} THEN created_at END) AS oldestUnresolvedAt
        FROM inbox WHERE tenant_id=? AND expires_at>?`,
        )
        .bind(auth.tenantId, now)
        .first<OperationsDto['inbox']>(),
      db(env)
        .prepare(
          `SELECT metric,value FROM usage WHERE tenant_id=? AND bucket=? AND metric IN ('messages','jev_calls','ai_input_chars','draft_calls','send_attempts') ORDER BY metric`,
        )
        .bind(auth.tenantId, new Date(now).toISOString().slice(0, 10))
        .all<{ metric: string; value: number }>(),
    ])
    if (!connections || !inbox) fail('operations_unavailable', 503)
    return ok({ connections, inbox, usage: usage.results } satisfies OperationsDto)
  }
  if (path === '/api/inbox-metrics' && method === 'GET') {
    requireRole(auth, ['owner'])
    // Inbox content is retained for 30 days, so a longer period would silently undercount.
    const days = z.coerce
      .number()
      .int()
      .min(1)
      .max(30)
      .parse(url.searchParams.get('days') ?? 30)
    // Count an inquiry as overdue at the same point its LINE reminder is due.
    const overdueAfter = betaEnabled(env) ? BETA_REMINDER_AFTER_MINUTES : FOLLOW_UP_AFTER_MINUTES
    return ok((await responseSummary(env, auth.tenantId, days, overdueAfter)) satisfies InboxMetricsDto)
  }
  if (path === '/api/evaluation-summary' && method === 'GET') {
    requireRole(auth, ['owner'])
    const days = z.coerce
      .number()
      .int()
      .min(1)
      .max(30)
      .parse(url.searchParams.get('days') ?? 30)
    return ok(await evaluationSummary(env, auth.tenantId, days))
  }
  if (path === '/api/gmail/connect' && method === 'POST') {
    const response = await beginOAuth(request, env, 'gmail', auth)
    return Response.json(
      { authorizationUrl: response.headers.get('location') },
      { headers: { 'set-cookie': response.headers.get('set-cookie') ?? '' } },
    )
  }
  if (path === '/api/tenant' && method === 'PATCH') {
    const { tenantId } = z
      .object({ tenantId: Id })
      .strict()
      .parse(await json(request))
    if (
      !(await db(env)
        .prepare(
          "SELECT m.user_id FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=? AND m.user_id=? AND t.status='active'",
        )
        .bind(tenantId, auth.userId)
        .first())
    )
      fail('forbidden', 403)
    await db(env).prepare('UPDATE sessions SET tenant_id=? WHERE token_hash=?').bind(tenantId, auth.sessionHash).run()
    return ok({ changed: true })
  }
  if (path === '/api/tenant' && method === 'DELETE') {
    requireRole(auth, ['owner'])
    const { confirm } = z
      .object({ confirm: z.literal('DELETE') })
      .strict()
      .parse(await json(request))
    void confirm
    await db(env).prepare("UPDATE tenants SET status='deleting' WHERE id=?").bind(auth.tenantId).run()
    const connections = await db(env)
      .prepare('SELECT id FROM connections WHERE tenant_id=?')
      .bind(auth.tenantId)
      .all<{ id: string }>()
    for (const c of connections.results)
      rpcOutcome(await env.MAILBOX.getByName(c.id, { locationHint: 'apac-ne' }).disconnect(auth, c.id, true))
    await db(env).prepare('DELETE FROM oauth_states WHERE tenant_id=?').bind(auth.tenantId).run()
    await db(env).batch([
      db(env).prepare('DELETE FROM notification_reminder_stops WHERE tenant_id=?').bind(auth.tenantId),
      db(env).prepare('DELETE FROM tenants WHERE id=?').bind(auth.tenantId),
    ])
    // Delete orphaned personal identity data only when the user belongs to no other organization.
    await db(env)
      .prepare('DELETE FROM users WHERE id=? AND NOT EXISTS(SELECT 1 FROM memberships WHERE user_id=?)')
      .bind(auth.userId, auth.userId)
      .run()
    return ok({ deleted: true })
  }
  if (path === '/api/members' && method === 'GET') {
    const rows = await db(env)
      .prepare(
        'SELECT m.user_id,m.role,u.email_cipher FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=?',
      )
      .bind(auth.tenantId)
      .all<MemberDto & { email_cipher: string }>()
    // Owners manage the members, so they see each member's address; others see roles only.
    return ok(
      await Promise.all(
        rows.results.map(async r => ({
          user_id: r.user_id,
          role: r.role,
          ...(auth.role === 'owner'
            ? { email: (await open(env, `user:${r.user_id}`, r.email_cipher).catch(() => null)) as string | null }
            : {}),
        })) satisfies Promise<MemberDto>[],
      ),
    )
  }
  if (path === '/api/members/invitations' && method === 'GET') return ok(await listMemberInvitations(env, auth))
  if (path === '/api/members/invitations' && method === 'POST')
    return ok(await inviteMember(env, auth, await json(request)))
  const invitationPath = path.match(/^\/api\/members\/invitations\/([^/]+)$/)
  if (invitationPath && method === 'DELETE') return ok(await revokeMemberInvitation(env, auth, invitationPath[1]))
  if (path === '/api/members' && method === 'POST') {
    requireRole(auth, ['owner'])
    const { userId, role } = z
      .object({ userId: Id, role: Role })
      .strict()
      .parse(await json(request))
    if (role === 'owner') await requireOperator(env, auth)
    if (userId === auth.userId) fail('cannot_change_own_role', 409)
    // Only a current member's role changes here. A new member joins by accepting an invitation
    // with their own Google sign-in, never by an owner naming another user's ID.
    const current = await db(env)
      .prepare('SELECT role FROM memberships WHERE tenant_id=? AND user_id=?')
      .bind(auth.tenantId, userId)
      .first<{ role: string }>()
    if (!current) fail('member_invitation_required', 404)
    if (current.role === 'owner') fail('owner_change_requires_operator', 409)
    const [changed] = await db(env).batch([
      db(env)
        .prepare("UPDATE memberships SET role=? WHERE tenant_id=? AND user_id=? AND role<>'owner'")
        .bind(role, auth.tenantId, userId),
      auditStatement(env, { tenantId: auth.tenantId, event: 'member_changed', actorId: auth.userId, result: role }),
    ])
    if (changed.meta.changes !== 1) fail('member_invitation_required', 404)
    return ok({ changed: true })
  }
  const intakePermissionPath = path.match(/^\/api\/members\/([^/]+)\/gmail-intake$/)
  if (intakePermissionPath && method === 'POST') {
    await requireOperator(env, auth)
    const userId = Id.parse(intakePermissionPath[1])
    const { allowed } = z
      .object({ allowed: z.boolean() })
      .strict()
      .parse(await json(request))
    const member = await db(env)
      .prepare(
        `SELECT u.email_cipher FROM users u JOIN memberships m ON m.user_id=u.id
      WHERE m.tenant_id=? AND m.user_id=? AND m.role='owner'`,
      )
      .bind(auth.tenantId, userId)
      .first<{ email_cipher: string }>()
    if (!member) fail('verified_owner_required', 409)
    const emailHash = await hash(
      z
        .email()
        .parse(await open(env, `user:${userId}`, member.email_cipher))
        .toLowerCase(),
    )
    await db(env).batch([
      allowed
        ? db(env)
            .prepare(
              `INSERT INTO gmail_intake_permissions(tenant_id,email_hash,granted_by,created_at)
      VALUES(?,?,?,?) ON CONFLICT DO NOTHING`,
            )
            .bind(auth.tenantId, emailHash, auth.userId, Date.now())
        : db(env)
            .prepare('DELETE FROM gmail_intake_permissions WHERE tenant_id=? AND email_hash=?')
            .bind(auth.tenantId, emailHash),
      auditStatement(env, {
        tenantId: auth.tenantId,
        actorId: auth.userId,
        event: 'gmail_intake_permission_changed',
        result: allowed ? 'allowed' : 'revoked',
      }),
    ])
    return ok({ allowed })
  }
  const memberPath = path.match(/^\/api\/members\/([^/]+)$/)
  if (memberPath && method === 'DELETE') {
    requireRole(auth, ['owner'])
    const userId = Id.parse(memberPath[1])
    const target = await db(env)
      .prepare('SELECT role FROM memberships WHERE tenant_id=? AND user_id=?')
      .bind(auth.tenantId, userId)
      .first<{ role: string }>()
    if (!target || target.role === 'owner') fail('member_change_rejected', 409)
    await db(env).batch([
      db(env).prepare('DELETE FROM memberships WHERE tenant_id=? AND user_id=?').bind(auth.tenantId, userId),
      // The person can be invited again later; their old invitation no longer admits them.
      db(env)
        .prepare('DELETE FROM member_invitations WHERE tenant_id=? AND claimed_user_id=?')
        .bind(auth.tenantId, userId),
      auditStatement(env, {
        tenantId: auth.tenantId,
        event: 'member_removed',
        actorId: auth.userId,
        result: 'removed',
      }),
    ])
    return ok({ removed: true })
  }
  if (path === '/api/connections' && method === 'GET') {
    const rows = await db(env)
      .prepare('SELECT * FROM connections WHERE tenant_id=? ORDER BY created_at')
      .bind(auth.tenantId)
      .all<Connection>()
    return ok(
      (await Promise.all(
        rows.results.map(async c => ({
          id: c.id,
          email: maskedFor(auth, z.email().parse(await open(env, `email:${c.tenant_id}:${c.id}`, c.email_cipher))),
          status: c.status,
          watchExpiresAt: c.watch_expires_at,
          lastSyncAt: c.last_sync_at,
          lastError: c.last_error,
        })),
      )) satisfies ConnectionDto[],
    )
  }
  const disconnectPath = path.match(/^\/api\/connections\/([^/]+)\/disconnect$/)
  if (disconnectPath && method === 'POST') {
    requireRole(auth, ['owner'])
    const c = await connection(env, Id.parse(disconnectPath[1]), auth.tenantId)
    rpcOutcome(await env.MAILBOX.getByName(c.id, { locationHint: 'apac-ne' }).disconnect(auth, c.id))
    return ok({ disconnected: true })
  }
  if (path === '/api/properties' && method === 'GET')
    return ok(
      (
        await db(env)
          .prepare('SELECT * FROM properties WHERE tenant_id=? ORDER BY name')
          .bind(auth.tenantId)
          .all<Property>()
      ).results,
    )
  if (path === '/api/properties' && method === 'POST') {
    requireRole(auth, ['owner'])
    const input = z
      .object({
        name: z.string().min(1).max(120),
        externalListingId: z.string().max(1000).transform(listingId).optional(),
      })
      .strict()
      .parse(await json(request))
    const id = crypto.randomUUID()
    await db(env).batch([
      db(env)
        .prepare('INSERT INTO properties(id,tenant_id,name,external_listing_id) VALUES(?,?,?,?)')
        .bind(id, auth.tenantId, input.name, input.externalListingId ?? null),
      db(env)
        .prepare('INSERT INTO config_versions(tenant_id,property_id,revision,created_at) VALUES(?,?,1,?)')
        .bind(auth.tenantId, id, Date.now()),
      auditStatement(env, {
        tenantId: auth.tenantId,
        propertyId: id,
        event: 'property_created',
        actorId: auth.userId,
        result: 'draft_only',
        configRevision: 1,
      }),
    ])
    return ok({ id, mode: 'draft_only' })
  }
  if (path === '/api/import/csv' && method === 'POST') {
    requireRole(auth, ['owner'])
    const { csv } = z
      .object({ csv: z.string().max(128000) })
      .strict()
      .parse(await json(request))
    return ok({ faqs: parseFaqCsv(csv), published: false })
  }
  const pPath = path.match(/^\/api\/properties\/([^/]+)\/(facts|faqs|mode|listing)$/)
  if (pPath) {
    const p = await property(env, auth.tenantId, Id.parse(pPath[1])),
      action = pPath[2]
    if (action === 'facts' && method === 'GET') {
      const row = await db(env)
        .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
        .bind(auth.tenantId, p.id, p.facts_revision)
        .first<{ facts_cipher: string }>()
      return ok({
        facts: row
          ? FactsSchema.parse(await open(env, `facts:${auth.tenantId}:${p.id}:${p.facts_revision}`, row.facts_cipher))
          : {},
        revision: p.facts_revision,
        confirmed: p.facts_confirmed === 1,
      } satisfies FactsResponseDto)
    }
    if (action === 'faqs' && method === 'GET')
      return ok({ faqs: await faqs(env, p), revision: p.faq_revision } satisfies FaqsResponseDto)
    requireRole(auth, ['owner'])
    // The Airbnb listing that binds new conversations to this property (see listing.ts).
    if (action === 'listing' && method === 'PUT') {
      const { externalListingId } = z
        .object({ externalListingId: z.string().max(1000).transform(listingId).nullable() })
        .strict()
        .parse(await json(request))
      const holder = externalListingId
        ? await db(env)
            .prepare('SELECT id FROM properties WHERE tenant_id=? AND external_listing_id=?')
            .bind(auth.tenantId, externalListingId)
            .first<{ id: string }>()
        : null
      if (holder && holder.id !== p.id) fail('listing_registration_conflict', 409)
      try {
        await db(env).batch([
          db(env)
            .prepare('UPDATE properties SET external_listing_id=? WHERE tenant_id=? AND id=?')
            .bind(externalListingId, auth.tenantId, p.id),
          auditStatement(env, {
            tenantId: auth.tenantId,
            propertyId: p.id,
            event: externalListingId ? 'listing_registered' : 'listing_cleared',
            actorId: auth.userId,
            result: 'settings',
          }),
        ])
      } catch (error) {
        if (/UNIQUE/i.test(String(error))) fail('listing_registration_conflict', 409)
        throw error
      }
      return ok({ externalListingId })
    }
    if (action === 'facts' && method === 'PUT') {
      const input = z
        .object({ facts: FactsSchema, confirmed: z.literal(true), expectedConfigRevision: z.number().int().positive() })
        .strict()
        .parse(await json(request))
      if (input.expectedConfigRevision !== p.config_revision) fail('version_conflict', 409)
      const revision = p.facts_revision + 1
      await db(env).batch([
        configVersion(env, p),
        db(env)
          .prepare(
            'INSERT INTO property_versions(tenant_id,property_id,revision,facts_cipher,approved_by,created_at) VALUES(?,?,?,?,?,?)',
          )
          .bind(
            auth.tenantId,
            p.id,
            revision,
            await seal(env, `facts:${auth.tenantId}:${p.id}:${revision}`, input.facts),
            auth.userId,
            Date.now(),
          ),
        db(env)
          .prepare(
            'UPDATE properties SET facts_revision=?,facts_confirmed=1,config_revision=config_revision+1 WHERE tenant_id=? AND id=?',
          )
          .bind(revision, auth.tenantId, p.id),
        auditStatement(env, {
          tenantId: auth.tenantId,
          propertyId: p.id,
          event: 'facts_approved',
          actorId: auth.userId,
          result: 'confirmed',
          factsRevision: revision,
          configRevision: p.config_revision + 1,
        }),
      ])
      return ok({ revision })
    }
    if (action === 'faqs' && method === 'PUT') {
      const input = z
        .object({
          faqs: z.array(FaqSchema).min(1).max(200),
          approved: z.literal(true),
          expectedConfigRevision: z.number().int().positive(),
          learningSource: HostFaqSource.optional(),
          standingRuleConfirmed: z.literal(true).optional(),
          conditionsConfirmed: z.literal(true).optional(),
        })
        .strict()
        .parse(await json(request))
      if (input.expectedConfigRevision !== p.config_revision) fail('version_conflict', 409)
      const reviewedSource = input.learningSource
        ? await checkHostFaqSource(env, auth.tenantId, p.id, input.learningSource)
        : null
      if (reviewedSource && (!input.standingRuleConfirmed || !input.conditionsConfirmed))
        fail('faq_source_confirmation_required', 409)
      if (new Set(input.faqs.map(f => f.id)).size !== input.faqs.length) fail('faq_ids_duplicate')
      if (input.faqs.some(f => f.autoSendOk && (!p.facts_confirmed || deterministicBlock(f.template))))
        fail('unsafe_faq_auto_approval', 409)
      const revision = p.faq_revision + 1
      const approvalAt = Date.now()
      const evidence = reviewedSource
        ? unchangedFaqEvidence(reviewedSource.item, reviewedSource.listingId, reviewedSource.history, approvalAt)
        : null
      const sourceGuard = evidence
        ? db(env)
            .prepare(
              `INSERT INTO config_versions(tenant_id,property_id,revision,created_at)
              VALUES(?,?,?,CASE WHEN ${evidence.sql} THEN ? ELSE NULL END)`,
            )
            .bind(auth.tenantId, p.id, p.config_revision + 1, ...evidence.args, approvalAt)
        : configVersion(env, p)
      const reserved = `EXISTS(SELECT 1 FROM config_versions WHERE tenant_id=? AND property_id=? AND revision=?)`
      const result = await db(env)
        .batch([
          sourceGuard,
          ...input.faqs.map(f =>
            db(env)
              .prepare(
                `INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at,translations_json) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${reserved}`,
              )
              .bind(
                auth.tenantId,
                p.id,
                revision,
                f.id,
                f.language,
                f.category,
                JSON.stringify(f.patterns),
                f.template,
                f.autoSendOk ? 1 : 0,
                auth.userId,
                Date.now(),
                f.reviewedTranslations ? JSON.stringify(f.reviewedTranslations) : null,
                auth.tenantId,
                p.id,
                p.config_revision + 1,
              ),
          ),
          db(env)
            .prepare(
              `UPDATE properties SET faq_revision=?,config_revision=config_revision+1 WHERE tenant_id=? AND id=? AND ${reserved}`,
            )
            .bind(revision, auth.tenantId, p.id, auth.tenantId, p.id, p.config_revision + 1),
          auditStatement(env, {
            tenantId: auth.tenantId,
            propertyId: p.id,
            event: 'faq_published',
            actorId: auth.userId,
            result: 'approved',
            decision: reviewedSource ? { learningSourceInboxId: reviewedSource.item.id } : undefined,
            faqRevision: revision,
            configRevision: p.config_revision + 1,
            factsRevision: p.facts_revision,
          }),
        ])
        .catch(error => {
          if (reviewedSource && /NOT NULL constraint failed.*config_versions\.created_at/is.test(String(error)))
            fail('faq_source_changed', 409)
          if (/UNIQUE constraint failed.*config_versions/is.test(String(error))) fail('version_conflict', 409)
          throw error
        })
      if (result[0].meta.changes !== 1) fail('faq_source_changed', 409)
      return ok({ revision })
    }
    if (action === 'mode' && method === 'PUT') {
      const input = z
        .object({ mode: Mode, consent: z.literal(true), expectedConfigRevision: z.number().int().positive() })
        .strict()
        .parse(await json(request))
      if (input.expectedConfigRevision !== p.config_revision) fail('version_conflict', 409)
      if (input.mode !== 'draft_only' && !sendReleased(env)) fail('send_release_closed', 409)
      if (input.mode === 'auto' && (!autoReleased(env) || !p.facts_confirmed || !p.faq_revision))
        fail('auto_release_closed', 409)
      await db(env).batch([
        configVersion(env, p),
        db(env)
          .prepare('UPDATE properties SET mode=?,config_revision=config_revision+1 WHERE tenant_id=? AND id=?')
          .bind(input.mode, auth.tenantId, p.id),
        auditStatement(env, {
          tenantId: auth.tenantId,
          propertyId: p.id,
          event: 'mode_changed',
          actorId: auth.userId,
          result: input.mode,
          configRevision: p.config_revision + 1,
          factsRevision: p.facts_revision,
          faqRevision: p.faq_revision,
        }),
      ])
      return ok({ mode: input.mode })
    }
  }
  if (path === '/api/inbox' && method === 'GET') {
    const filter = z.enum(['all', 'drafts', 'review', 'records']).parse(url.searchParams.get('filter') ?? 'all')
    const before = url.searchParams.get('before')
      ? z.coerce.number().int().positive().parse(url.searchParams.get('before'))
      : Date.now() + 1
    const beforeId = url.searchParams.has('beforeId')
      ? Id.parse(url.searchParams.get('beforeId'))
      : 'ffffffff-ffff-ffff-ffff-ffffffffffff'
    const paged = url.searchParams.get('page') === '1',
      priority = paged && filter !== 'records',
      beforeUrgent = z.coerce
        .number()
        .int()
        .min(0)
        .max(1)
        .parse(url.searchParams.get('beforeUrgent') ?? 1),
      timeCursor = '(created_at<? OR (created_at=? AND id<?))',
      cursor = priority ? `(urgent<? OR (urgent=? AND ${timeCursor}))` : timeCursor,
      cursorArgs = priority ? [beforeUrgent, beforeUrgent, before, before, beforeId] : [before, before, beforeId]
    const rows = await db(env)
      .prepare(
        `SELECT * FROM inbox WHERE tenant_id=? AND ${cursor} AND expires_at>? AND (${InboxFilter[filter]}) ORDER BY ${priority ? 'urgent DESC,' : ''}created_at DESC,id DESC LIMIT 50`,
      )
      .bind(auth.tenantId, ...cursorArgs, Date.now())
      .all<Inbox>()
    await audit(env, { tenantId: auth.tenantId, event: 'inbox_viewed', actorId: auth.userId, result: 'read' })
    const categories = faqCategoryLookup(env, auth.tenantId)
    const evidenceCache: ReplyEvidenceCache = new Map()
    // The list is a summary: an inquiry counts as opened when its own view is opened.
    const items = (
      await Promise.all(rows.results.map(i => inboxDto(env, i, categories, evidenceCache, auth.role)))
    ).filter(
      i => (filter !== 'drafts' || !!i.content?.draft.trim()) && (filter !== 'review' || i.work?.kind !== 'reply'),
    )
    const last = rows.results.at(-1)
    return ok(
      paged
        ? {
            items,
            next:
              rows.results.length === 50 && last
                ? { time: last.created_at, id: last.id, ...(priority ? { urgent: last.urgent ? 1 : 0 } : {}) }
                : null,
            scope: 'page',
          }
        : items,
    )
  }
  const sharedWorkPath = path.match(/^\/api\/inbox\/([^/]+)\/shared-work$/)
  if (sharedWorkPath && ['GET', 'PUT'].includes(method)) {
    const id = Id.parse(sharedWorkPath[1])
    if (method === 'GET') return ok(await sharedWorkResponse(env, auth, await inbox(env, auth.tenantId, id)))
    return ok(await mutateSharedWork(env, auth, id, await json(request)))
  }
  const linePreviewPath = path.match(/^\/api\/inbox\/([^/]+)\/line-preview$/)
  if (linePreviewPath && method === 'GET') {
    const row = await inbox(env, auth.tenantId, Id.parse(linePreviewPath[1]))
    if (row.expires_at <= Date.now() || !row.content_cipher) fail('inbox_not_found', 404)
    const content = ContentSchema.parse(await open(env, inboxAad(row), row.content_cipher)),
      card = await inquiryNotificationCard(env, row, content)
    return ok({
      heading: cardTexts(card.contents.header),
      body: cardTexts(card.contents.body),
      lineEnabled: env.LINE_NOTIFICATIONS_ENABLED === 'true',
      sendPerformed: false,
    } satisfies LinePreviewDto)
  }
  const conversationPath = path.match(/^\/api\/inbox\/([^/]+)\/conversation$/)
  if (conversationPath && method === 'GET') {
    const row = await inbox(env, auth.tenantId, Id.parse(conversationPath[1]))
    if (row.expires_at <= Date.now()) fail('inbox_not_found', 404)
    // Reading surrounding records is not opening each inquiry individually.
    return ok(await conversationContext(env, row))
  }
  const learningPath = path.match(/^\/api\/inbox\/([^/]+)\/faq-learning$/)
  if (learningPath && method === 'GET') {
    const row = await inbox(env, auth.tenantId, Id.parse(learningPath[1]))
    if (row.expires_at <= Date.now()) fail('inbox_not_found', 404)
    return ok(await hostFaqReview(env, row, auth.role === 'owner'))
  }
  const focusedInbox = path.match(/^\/api\/inbox\/([^/]+)$/)
  if (focusedInbox && method === 'GET') {
    const row = await inbox(env, auth.tenantId, Id.parse(focusedInbox[1]))
    if (row.expires_at <= Date.now()) fail('inbox_not_found', 404)
    const item = await inboxDto(env, row, undefined, undefined, auth.role)
    await recordOpened(env, auth, [item.id])
    return ok(item)
  }
  const evaluationPath = path.match(/^\/api\/inbox\/([^/]+)\/evaluation$/)
  if (evaluationPath && (method === 'GET' || method === 'PUT')) {
    requireRole(auth, ['owner'])
    const item = await inbox(env, auth.tenantId, Id.parse(evaluationPath[1]))
    if (method === 'GET') return ok((await evaluationSnapshot(env, item)).dto)
    await saveInboxEvaluation(env, auth, item, EvaluationInput.parse(await json(request)))
    return ok({ saved: true })
  }
  const templatesPath = path.match(/^\/api\/inbox\/([^/]+)\/templates$/)
  if (templatesPath && ['GET', 'POST'].includes(method)) {
    requireRole(auth, ['owner', 'reviewer'])
    const item = await inbox(env, auth.tenantId, Id.parse(templatesPath[1]))
    if (method === 'GET') return ok(await templateDraftOptions(env, item))
    const input = z
      .object({ faqId: FaqSchema.shape.id, expectedConfigRevision: z.number().int().positive() })
      .strict()
      .parse(await json(request))
    rpcOutcome(
      await env.MAILBOX.getByName(item.connection_id, { locationHint: 'apac-ne' }).saveTemplateDraft(
        auth,
        item.id,
        input.faqId,
        input.expectedConfigRevision,
      ),
    )
    return ok({ updated: true })
  }
  const referencePath = path.match(/^\/api\/inbox\/([^/]+)\/reference$/)
  if (referencePath && (method === 'GET' || method === 'PUT')) {
    requireRole(auth, ['owner', 'reviewer'])
    const id = Id.parse(referencePath[1])
    if (method === 'PUT') return ok(await confirmReference(env, auth, id, await json(request)))
    const result = await referenceReview(env, await inbox(env, auth.tenantId, id))
    if (!result) fail('reference_unavailable', 409)
    return ok(result)
  }
  const draftPath = path.match(/^\/api\/inbox\/([^/]+)\/draft$/)
  if (draftPath && method === 'PUT') {
    requireRole(auth, ['owner', 'reviewer'])
    const { body } = z
      .object({ body: z.string().max(4000) })
      .strict()
      .parse(await json(request))
    const item = await inbox(env, auth.tenantId, Id.parse(draftPath[1]))
    rpcOutcome(
      await env.MAILBOX.getByName(item.connection_id, { locationHint: 'apac-ne' }).saveDraft(auth, item.id, body),
    )
    return ok({ updated: true })
  }
  const iPath = path.match(/^\/api\/inbox\/([^/]+)\/(property|approve|reconcile|handled|host-coverage)$/)
  if (iPath && method === 'POST') {
    requireRole(auth, ['owner', 'reviewer'])
    const item = await inbox(env, auth.tenantId, Id.parse(iPath[1])),
      box = env.MAILBOX.getByName(item.connection_id, { locationHint: 'apac-ne' })
    if (iPath[2] === 'host-coverage') {
      z.object({})
        .strict()
        .parse(await json(request))
      rpcOutcome(await box.checkHostReply(auth, item.id))
    } else if (iPath[2] === 'handled') {
      const input = z
        .object({
          confirm: z.literal(true),
          confirmSharedWorkDone: z.literal(true).optional(),
          expectedSharedWorkRevision: z.number().int().nonnegative().optional(),
        })
        .strict()
        .parse(await json(request))
      rpcOutcome(
        await box.markHandled(auth, item.id, input.expectedSharedWorkRevision, input.confirmSharedWorkDone ?? false),
      )
    } else if (iPath[2] === 'property') {
      const { propertyId, rememberListing } = z
        .object({ propertyId: Id, rememberListing: z.boolean().optional() })
        .strict()
        .parse(await json(request))
      rpcOutcome(await box.bindProperty(auth, item.id, propertyId, rememberListing ?? false))
    } else if (iPath[2] === 'approve') {
      if (!sendReleased(env)) fail('send_release_closed', 409)
      const { body, confirm } = z
        .object({ body: z.string().min(1).max(4000).optional(), confirm: z.literal(true) })
        .strict()
        .parse(await json(request))
      void confirm
      rpcOutcome(await box.approve(auth, item.id, body))
    } else rpcOutcome(await box.reconcile(auth, item.id))
    return ok({ updated: true })
  }
  if (path === '/api/audit' && method === 'GET') {
    const before = url.searchParams.get('before')
      ? z.coerce.number().int().positive().parse(url.searchParams.get('before'))
      : Date.now() + 1
    const beforeId = url.searchParams.has('beforeId')
      ? Id.parse(url.searchParams.get('beforeId'))
      : 'ffffffff-ffff-ffff-ffff-ffffffffffff'
    return ok(
      (
        await db(env)
          .prepare(
            "SELECT * FROM audit_events WHERE tenant_id=? AND event<>'reference_reply_shadow' AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT 100",
          )
          .bind(auth.tenantId, before, before, beforeId)
          .all<AuditDto>()
      ).results,
    )
  }
  return new Response('not_found', { status: 404 })
}
