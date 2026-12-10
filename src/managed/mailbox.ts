import { auditTenant } from './daily-audit'
import { prepareLineLanguage } from './line-language'
import { prepareReplyTranslation } from './faq-reply-translation'
import { allowsHostLine } from './notification-policy'
import { referenceRepliesEnabled } from './guest-line-policy'
import { prepareInquiryNotification } from './line-notifications'
import { airbnbConversation, matchStoredHostReplies } from './host-reply-matching'
import { learnStoredHostReply } from './host-faq-learning'
import { dueHostFaqMessages, hostFaqLearningEnabled, hostFaqRetryObjectName } from './host-faq-learning-jobs'
import { recordHostFeedback } from './host-feedback'
import { ignoredMailReference, IGNORED_MAIL_REFERENCE_VERSION } from './ignored-mail'
import { DurableObject } from 'cloudflare:workers'
import { z } from 'zod'
import { readJsonLimited, withTimeout } from '../http'
import { Tokens } from './auth'
import { connectionAad, inboxAad, open, seal, hash } from './crypto'
import { audit, auditStatement, connection, db, faqs, inbox, property, quota, requireRole } from './db'
import { finishPredictionReview, preparePredictionDraft } from './reference-context'
import type { PredictionDiagnostic, PredictionTiming } from './reference-prediction'
import { observeReferenceReplyShadow } from './reference-reply-shadow'
import { saveNewInquiry } from './mailbox-intake-store'
import {
  GmailClient,
  authenticatedAirbnb,
  parseNotification,
  buildReply,
  singleHeader,
  headerValues,
  relayAddress,
} from './gmail'
import { failureKind } from './jev'
import { decideManaged, deterministicUrgent, instructionTripwire, POLICY_VERSION, AssessmentSchema } from './safety'
import { DRAFT_POLICY_VERSION } from './draft-judgment'
import {
  structuredViews,
  structureNotification,
  hostNotificationText,
  hostRepliedLastText,
  hasNoThreadLink,
  hasNoMessageLayout,
} from './notification-structure'
import {
  providerMessageTime,
  saveHostNotice,
  hostNoticeAlreadySaved,
  reconcileHostReply,
  reconcileInboxHostReply,
} from './host-replies'
import { reserveSend, finishSend, type SendClaim } from './send-ledger'
import { renewMailboxWatch, SCAN_KEY, syncIntakeHistory, syncMailboxHistory, watchNeedsRenewal } from './history'
import {
  CONVERSATION_DAILY_JUDGMENTS,
  CONVERSATION_DAILY_LIMIT_REASON,
  conversationLimitKey,
  requireLiveConnection,
  liveScopeKey,
  reserveConversationJudgment,
  reserveMailRead,
  type LiveScope,
} from './live-review'
import {
  autoRenewBetaMailbox,
  autoRenewalNotice,
  betaEnabled,
  configureBetaMailbox,
  intakeMailboxLabel,
  runtimeScope,
} from './beta-mailbox'
import type { CoverageDto } from './ui-contracts'
import { notificationSettings } from './notification-settings'
import { InquiryDedup } from './inquiry-dedup'
import { requestNotificationWake, flushTenantNotifications, operatorAlert } from './notification-delivery'
import { requireAllowedUser, requireAllowedHash } from './access'
import { templateDraftOptions } from './template-drafts'
import { draftEditPermille } from './draft-edits'
import { savedReplyStatement, handledStatement } from './response-metrics'
import { sharedWorkPendingSql, sharedWorkHandledGuard, sharedWorkHandledStatements } from './shared-work'
import { liveQuotaUsage } from './quota-notice'
import { observePipeline } from './pipeline-observation'
import { saveUatSheetGrant, stopUatSheet, syncUatSheet, requireUatSheetAccess } from './uat-sheets'
import {
  ContentSchema,
  FactsSchema,
  ManagedError,
  draftOnlyGuarded,
  fail,
  rpcOutcome,
  sendReleased,
  type Auth,
  type Connection,
  type Content,
  type Inbox,
  type ManagedEnv,
  type Property,
  type RpcResult,
} from './types'
import { evaluationKey, judgeMailboxInquiry, judgmentFetch, type JudgmentScope, type Outcome } from './mailbox-judgment'

export class MailboxCoordinator extends DurableObject<ManagedEnv> {
  private tail: Promise<void> = Promise.resolve()
  // RPC can interleave while doing external I/O. All refresh/sync/send/disconnect operations share this mutex.
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
  private async execute(fn: () => Promise<void>): Promise<RpcResult> {
    try {
      await this.exclusive(fn)
      return { ok: true }
    } catch (error) {
      return error instanceof ManagedError
        ? { ok: false, code: error.code, status: error.status }
        : { ok: false, code: 'mailbox_operation_failed', status: 503 }
    }
  }
  private async resolve(id: string, tenant?: string): Promise<Connection> {
    if (!this.ctx.id.equals(this.env.MAILBOX.idFromName(id))) fail('mailbox_identity_mismatch', 403)
    return connection(this.env, id, tenant)
  }
  private async reauthorize(auth: Auth, roles: Auth['role'][], allowDeleting = false): Promise<void> {
    const row = await db(this.env)
      .prepare(
        `SELECT m.role FROM sessions s JOIN memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id
      JOIN tenants t ON t.id=s.tenant_id
      WHERE s.token_hash=? AND s.tenant_id=? AND s.user_id=? AND s.expires_at>? AND (t.status='active' OR ?=1)`,
      )
      .bind(auth.sessionHash, auth.tenantId, auth.userId, Date.now(), allowDeleting ? 1 : 0)
      .first<{ role: Auth['role'] }>()
    if (!row) fail('session_expired', 401)
    await requireAllowedUser(this.env, auth.userId)
    requireRole({ ...auth, role: row.role }, roles)
  }
  private async client(c: Connection): Promise<GmailClient> {
    if (!['active', 'degraded'].includes(c.status) || !c.token_cipher) fail('gmail_reconnect_required', 409)
    const saved = z.object({ refresh_token: z.string() }).parse(await open(this.env, connectionAad(c), c.token_cipher))
    // The timeout covers the response body; its timer stops once the body is read.
    const response = await withTimeout(10000, async signal => {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'manual',
        signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: this.env.GOOGLE_CLIENT_ID,
          client_secret: this.env.GOOGLE_CLIENT_SECRET ?? '',
          grant_type: 'refresh_token',
          refresh_token: saved.refresh_token,
        }),
      })
      return { ok: r.ok, body: await readJsonLimited(r, r.ok ? 24000 : 4000) }
    })
    if (!response.ok) {
      // Only invalid_grant is treated as revocation; other provider failures retain the encrypted grant.
      const error = z.object({ error: z.string() }).safeParse(response.body)
      if (error.success && error.data.error === 'invalid_grant') {
        await db(this.env).batch([
          db(this.env)
            .prepare(
              "UPDATE connections SET status='reconnect_required',token_cipher=NULL,last_error='invalid_grant' WHERE tenant_id=? AND id=?",
            )
            .bind(c.tenant_id, c.id),
          auditStatement(this.env, {
            tenantId: c.tenant_id,
            connectionId: c.id,
            event: 'gmail_revoked',
            actorId: 'system',
            result: 'reconnect_required',
          }),
        ])
      }
      fail('gmail_refresh_failed', 503)
    }
    const tokens = Tokens.parse(response.body)
    if (tokens.refresh_token)
      await db(this.env)
        .prepare('UPDATE connections SET token_cipher=? WHERE tenant_id=? AND id=?')
        .bind(await seal(this.env, connectionAad(c), { refresh_token: tokens.refresh_token }), c.tenant_id, c.id)
        .run()
    return new GmailClient(tokens.access_token, fetch, sendReleased(this.env))
  }
  sync(id: string): Promise<RpcResult> {
    return this.execute(() => this.syncInternal(id))
  }
  configureBeta(auth: Auth, id: string, input: unknown): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner'])
      const c = await this.resolve(id, auth.tenantId)
      await configureBetaMailbox(this.env, auth, c, input)
    })
  }
  checkCoverage(auth: Auth, id: string): Promise<RpcResult & { coverage?: CoverageDto }> {
    let coverage: CoverageDto | undefined
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner'])
      const c = await this.resolve(id, auth.tenantId)
      if (!betaEnabled(this.env)) fail('beta_not_enabled', 409)
      await requireAllowedHash(this.env, c.email_hash, false, c.tenant_id)
      const scope = await runtimeScope(this.env, c),
        now = Date.now()
      if (!scope || scope.beta.paused || now < scope.after * 1000 || now >= scope.before * 1000)
        fail('beta_period_expired', 409)
      if (!(await quota(this.env, c.tenant_id, 'coverage_checks', 6))) fail('rate_limited', 429)
      const gmail = await this.client(c),
        before = Math.min(scope.before, Math.floor(now / 1000) + 1),
        ids = new Set<string>()
      let token: string | undefined,
        overflow = false
      for (let page = 0; page < 5; page++) {
        const result = await gmail.recent(token, { after: scope.after, before, labelId: scope.labelId })
        for (const message of result.messages) {
          if (ids.size < 100) ids.add(message.id)
          else if (!ids.has(message.id)) overflow = true
        }
        token = result.nextPageToken
        if (!token) break
      }
      const saved = ids.size
        ? await db(this.env)
            .prepare(
              'SELECT message_id FROM inbox WHERE tenant_id=? AND connection_id=? AND message_id IN (SELECT value FROM json_each(?))',
            )
            .bind(c.tenant_id, c.id, JSON.stringify([...ids]))
            .all<{ message_id: string }>()
        : { results: [] }
      const savedIds = new Set(saved.results.map(r => r.message_id))
      let ignored = 0
      for (const id of ids) if (!savedIds.has(id) && (await this.ctx.storage.get('ignored:' + id))) ignored++
      coverage = {
        checkedAt: now,
        listed: ids.size,
        saved: savedIds.size,
        ignored,
        unrecordedCandidates: ids.size - savedIds.size - ignored,
        truncated: !!token || overflow,
        after: scope.after * 1000,
        before: before * 1000,
      }
      await audit(this.env, {
        tenantId: c.tenant_id,
        connectionId: c.id,
        event: 'coverage_checked',
        actorId: auth.userId,
        result: 'metadata_only',
        decision: coverage,
      })
      // Inspection never advances the sync cursor or fabricates saved inquiries.
      if (coverage.unrecordedCandidates) await this.env.JOBS.send({ connectionId: c.id, kind: 'catchup' })
    }).then(out => ({ ...out, ...(out.ok ? { coverage } : {}) }))
  }
  // Hourly push-loss recovery uses the same durable cursor, dedupe and quotas as
  // a real push, only inside the already approved read-only new-mail window.
  catchUp(id: string): Promise<RpcResult> {
    return this.execute(async () => {
      const c = await this.resolve(id)
      await this.renewIntake(c)
      const scope = await runtimeScope(this.env, c)
      if (!scope || scope.beta.paused || Date.now() < scope.after * 1000 || Date.now() >= scope.before * 1000) return
      requireLiveConnection(scope, c)
      await requireAllowedHash(this.env, c.email_hash, false, c.tenant_id)
      if (
        !['active', 'degraded', 'reconnect_required'].includes(c.status) ||
        !(await db(this.env).prepare("SELECT id FROM tenants WHERE id=? AND status='active'").bind(c.tenant_id).first())
      )
        return
      if ((await liveQuotaUsage(this.env, scope)).reads >= scope.maxMessages) {
        this.wakeNotifications(c.tenant_id)
        return
      }
      await this.syncInternal(id, true)
    })
  }
  // Scheduled work renews the push subscription and handles known attempts only.
  // It never discovers new mail with history.list/messages.list: new mail uses push.
  maintain(id: string): Promise<RpcResult> {
    return this.execute(async () => {
      const c = await this.resolve(id)
      await requireAllowedHash(this.env, c.email_hash, false, c.tenant_id)
      if (
        !(await db(this.env).prepare("SELECT id FROM tenants WHERE id=? AND status='active'").bind(c.tenant_id).first())
      )
        return
      const live = await runtimeScope(this.env, c)
      if (betaEnabled(this.env) && (!live || live.beta.paused)) return
      if (live) requireLiveConnection(live, c)
      try {
        if (live && (Date.now() < live.after * 1000 || Date.now() >= live.before * 1000)) return
        if (!['active', 'degraded'].includes(c.status)) return
        const pending = await db(this.env)
          .prepare(
            "SELECT * FROM inbox WHERE tenant_id=? AND connection_id=? AND status IN ('sending','send_unknown') LIMIT 5",
          )
          .bind(c.tenant_id, c.id)
          .all<Inbox>()
        const renew = watchNeedsRenewal(c)
        if (renew || pending.results.length) {
          const gmail = await this.client(c)
          if (renew) await renewMailboxWatch(this.env, c, gmail, live?.labelId)
          for (const item of pending.results) await this.reconcileInternal(c, gmail, item)
        }
      } finally {
        if (live) this.wakeNotifications(c.tenant_id)
      }
    })
  }
  syncRequested(auth: Auth, id: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner'])
      await this.resolve(id, auth.tenantId)
      await this.syncInternal(id)
    })
  }
  private async syncInternal(id: string, renewed = false): Promise<void> {
    const c = await this.resolve(id)
    await requireAllowedHash(this.env, c.email_hash, false, c.tenant_id)
    if (!renewed) await this.renewIntake(c)
    const live = await runtimeScope(this.env, c)
    if (betaEnabled(this.env) && (!live || live.beta.paused)) return
    if (live) requireLiveConnection(live, c)
    // A mailbox that needs reconnecting no longer syncs, but its owner still hears about
    // it, and about unanswered inquiries, until the approved window ends.
    if (
      live &&
      c.status === 'reconnect_required' &&
      Date.now() >= live.after * 1000 &&
      Date.now() < live.before * 1000 &&
      (await db(this.env).prepare("SELECT id FROM tenants WHERE id=? AND status='active'").bind(c.tenant_id).first())
    ) {
      this.wakeNotifications(c.tenant_id)
      return
    }
    if (!['active', 'degraded'].includes(c.status)) return
    if (
      !(await db(this.env).prepare("SELECT id FROM tenants WHERE id=? AND status='active'").bind(c.tenant_id).first())
    )
      return
    if (live) {
      try {
        if (Date.now() >= live.after * 1000 && Date.now() < live.before * 1000) await this.syncLiveReview(c, live)
      } finally {
        // Alerts and already-saved work still need a wake if Gmail failed.
        this.wakeNotifications(c.tenant_id)
      }
      return
    }
    if (!(await quota(this.env, c.tenant_id, `sync:${c.id}`, 60, 1, new Date().toISOString().slice(0, 13))))
      fail('sync_rate_limited', 429)
    const gmail = await this.client(c)
    const complete = await syncMailboxHistory(this.env, c, gmail, this.ctx.storage, (id, recovery) =>
      this.processMessage(c, gmail, id, recovery),
    )
    const pending = await db(this.env)
      .prepare(
        "SELECT * FROM inbox WHERE tenant_id=? AND connection_id=? AND status IN ('sending','send_unknown') LIMIT 5",
      )
      .bind(c.tenant_id, c.id)
      .all<Inbox>()
    for (const item of pending.results) await this.reconcileInternal(c, gmail, item)
    if (complete)
      await db(this.env)
        .prepare(
          "UPDATE connections SET status='active',last_sync_at=?,last_error=NULL WHERE tenant_id=? AND id=? AND status IN ('active','degraded')",
        )
        .bind(Date.now(), c.tenant_id, c.id)
        .run()
    else await this.env.JOBS.send({ connectionId: c.id })
  }
  private async syncLiveReview(c: Connection, scope: LiveScope): Promise<void> {
    if (!(await quota(this.env, c.tenant_id, `sync:${c.id}`, 60, 1, new Date().toISOString().slice(0, 13))))
      fail('sync_rate_limited', 429)
    const gmail = await this.client(c)
    const { complete, limited } = await syncIntakeHistory(this.env, c, gmail, this.ctx.storage, scope, id =>
      this.processMessage(c, gmail, id, false, scope),
    )
    if (!complete) await this.env.JOBS.send({ connectionId: c.id })
    if (complete && !limited)
      await db(this.env)
        .prepare(
          "UPDATE connections SET status='active',last_sync_at=?,last_error=NULL WHERE tenant_id=? AND id=? AND status IN ('active','degraded')",
        )
        .bind(Date.now(), c.tenant_id, c.id)
        .run()
  }
  // Operator-enabled continuation of the intake window (see autoRenewBetaMailbox). The
  // operator hears about every automatic extension or new run, and about a blocked one.
  // An organization must have saved a notification configuration before automatic
  // continuation. Provisioning a paused, empty settings row is not a setup action.
  private async renewIntake(c: Connection): Promise<void> {
    try {
      if (!(await notificationSettings(this.env, c.tenant_id))?.revision) return
      const renewal = await autoRenewBetaMailbox(this.env, c)
      if (!renewal) return
      const notice = autoRenewalNotice(renewal, await intakeMailboxLabel(this.env, c))
      // The notification alarm can pick up an existing notice without creating another one.
      if (await operatorAlert(this.env, c.tenant_id, notice.key, notice.reason, notice.text))
        this.wakeNotifications(c.tenant_id)
    } catch {
      console.warn(JSON.stringify({ event: 'intake_renewal_failed' }))
    }
  }
  // The operator hears once a day per conversation; the held messages stay in the app for review.
  private async alertConversationLimit(c: Connection, conversation: string): Promise<void> {
    try {
      const day = new Date().toISOString().slice(0, 10)
      if (
        await operatorAlert(
          this.env,
          c.tenant_id,
          `conversation-limit:${day}:${conversation}`,
          'quota',
          `1つの会話の新着が今日の上限（${CONVERSATION_DAILY_JUDGMENTS}通）を超えました。この会話の以降の新着はAIの判定とLINE通知をせず、アプリに「確認が必要」として残します。アプリの一覧で内容を確認してください。`,
        )
      )
        this.wakeNotifications(c.tenant_id)
    } catch {
      console.warn(JSON.stringify({ event: 'conversation_limit_alert_failed' }))
    }
  }
  private wakeNotifications(tenantId: string): void {
    // A wake is advisory. Work is already in D1 and can be picked up by scheduled recovery.
    this.ctx.waitUntil(requestNotificationWake(this.env, tenantId))
  }
  // Remembered like other ignored mail, so a recovery scan does not fetch and judge it again.
  private async ignoreMail(
    c: Connection,
    messageId: string,
    event: string,
    result = 'ignored',
    receivedAt?: number,
  ): Promise<void> {
    await this.ctx.storage.put(`ignored:${messageId}`, Date.now() + 14 * 86400000)
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 86400000)
    await audit(this.env, {
      tenantId: c.tenant_id,
      connectionId: c.id,
      event,
      actorId: 'system:rules',
      result,
      decision: {
        sourceRefVersion: IGNORED_MAIL_REFERENCE_VERSION,
        sourceRef: await ignoredMailReference(c, messageId),
        ...(Number.isSafeInteger(receivedAt) && receivedAt! > 0 ? { receivedAt } : {}),
      },
    })
  }
  private async processMessage(
    c: Connection,
    gmail: GmailClient,
    messageId: string,
    recovery: boolean,
    live?: LiveScope,
  ): Promise<void> {
    const dedup = live ? new InquiryDedup(this.env, c, messageId) : null
    try {
      if (dedup && (await dedup.previous())) return
      await this.processMessageInternal(c, gmail, messageId, recovery, live, dedup)
    } finally {
      if (dedup) await dedup.release()
    }
  }
  private async processMessageInternal(
    c: Connection,
    gmail: GmailClient,
    messageId: string,
    recovery: boolean,
    live?: LiveScope,
    dedup: InquiryDedup | null = null,
  ): Promise<void> {
    const existing = await db(this.env)
      .prepare('SELECT * FROM inbox WHERE tenant_id=? AND connection_id=? AND message_id=?')
      .bind(c.tenant_id, c.id, messageId)
      .first<Inbox>()
    if (existing) {
      await reconcileInboxHostReply(this.env, existing)
      if (existing.status === 'auto_ready' && !recovery) await this.sendInternal(c, gmail, existing, null)
      else if (existing.status === 'sending' || existing.status === 'send_unknown')
        await this.reconcileInternal(c, gmail, existing)
      return
    }
    const hostNotice = await hostNoticeAlreadySaved(this.env, c, messageId)
    if (hostNotice) {
      if (hostNotice.conversation_hash) await reconcileHostReply(this.env, c.tenant_id, hostNotice.conversation_hash)
      await this.matchHostNotice(c, messageId, live, undefined, true)
      return
    }
    if (await this.ctx.storage.get(`ignored:${messageId}`)) return
    let metadata
    try {
      metadata = await gmail.message(messageId)
    } catch (e) {
      if (e instanceof ManagedError && e.code === 'gmail_not_found') return
      throw e
    }
    if (!authenticatedAirbnb(metadata) || metadata.labelIds.includes('SENT') || metadata.labelIds.includes('DRAFT')) {
      await this.ctx.storage.put(`ignored:${messageId}`, Date.now() + 14 * 86400000)
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 86400000)
      return
    }
    if (live) {
      const date = Number(metadata.internalDate)
      if (
        date < live.after * 1000 ||
        date >= live.before * 1000 ||
        !metadata.labelIds.includes(live.labelId) ||
        Date.now() >= live.before * 1000
      )
        return
    }
    if (dedup) {
      const duplicate = await dedup.metadata(metadata)
      if (duplicate) {
        await dedup.merge(duplicate, metadata.threadId)
        return
      }
    }
    // Admission includes failed raw retrievals, unbound mail and mail eligible for human review.
    await reserveMailRead(this.env, c.tenant_id, live)
    if (live && Date.now() >= live.before * 1000) return
    const id = crypto.randomUUID(),
      now = Date.now()
    let content: Content = {
      body: '',
      draft: '',
      subject: live ? (headerValues(metadata, 'subject')[0] ?? '').slice(0, 1000) : '',
      replyTo: '',
      rfcMessageId: '',
      references: '',
      internalDate: Number(metadata.internalDate),
      authenticated: false,
      draftSource: 'none',
    }
    let suggested: string | null = null,
      p: Property | null = null,
      outcome: Outcome | null = null,
      autoBound = false
    let reason = 'mail_parse_failed',
      status: Inbox['status'] = 'review'
    let hostDetected = false,
      conversationLimited = false
    try {
      const parsed = await parseNotification(gmail, metadata)
      content = parsed.content
      if (hostNotificationText(content)) {
        hostDetected = true
        await saveHostNotice(this.env, c, content, metadata, live)
        await this.matchHostNotice(c, messageId, live)
        return
      }
      // Only a guest's message can start an inquiry. Mail without the conversation link Airbnb puts on every
      // message notification (booking, cancellation, review, account mail) is neither stored nor notified, and a
      // digest whose latest message is the host's is left alone unless any of its text trips a safety check.
      const notMessage = hasNoThreadLink(content)
        ? 'no_thread_link'
        : hasNoMessageLayout(content)
          ? 'no_message_layout'
          : null
      if (notMessage) {
        await this.ignoreMail(c, messageId, 'non_message_mail_ignored', notMessage, Number(metadata.internalDate))
        return
      }
      const hostLast = hostRepliedLastText(content)
      // A checked provider digest contains no new guest message after this host reply.
      // Nonurgent words in the older conversation must not create another inquiry.
      // Keep urgent situations and system-manipulation text on the review path.
      if (hostLast !== null && !deterministicUrgent(hostLast) && !instructionTripwire(hostLast)) {
        await this.ignoreMail(c, messageId, 'host_latest_mail_ignored', 'ignored', Number(metadata.internalDate))
        return
      }
      if (dedup) {
        const duplicate = await dedup.content(metadata, content)
        if (duplicate) {
          await dedup.merge(duplicate, metadata.threadId)
          return
        }
      }
      suggested = parsed.listingId
      const binding = await db(this.env)
        .prepare('SELECT property_id FROM thread_bindings WHERE tenant_id=? AND connection_id=? AND thread_id=?')
        .bind(c.tenant_id, c.id, metadata.threadId)
        .first<{ property_id: string }>()
      if (binding) p = await property(this.env, c.tenant_id, binding.property_id)
      else if (parsed.listingId) {
        // A new conversation about a listing the owner registered takes that property: the
        // listing comes only from the link Airbnb renders, never from the guest's words.
        const registered = await db(this.env)
          .prepare('SELECT id FROM properties WHERE tenant_id=? AND external_listing_id=?')
          .bind(c.tenant_id, parsed.listingId)
          .first<{ id: string }>()
        if (registered) {
          p = await property(this.env, c.tenant_id, registered.id)
          autoBound = true
        }
      }
      // A conversation over its daily allowance is checked without AI, before any model call.
      if (!recovery) {
        const conversation = await conversationLimitKey(await airbnbConversation(content), c.id, metadata.threadId)
        conversationLimited = !(await reserveConversationJudgment(this.env, c.tenant_id, conversation))
        if (conversationLimited) await this.alertConversationLimit(c, conversation)
      }
      outcome = await judgeMailboxInquiry(this.env, c, content, p, {
        reviewOnly: conversationLimited,
        ...(conversationLimited ? { reviewReason: CONVERSATION_DAILY_LIMIT_REASON } : {}),
        recovery,
        live,
        allowSend: !live && !recovery,
      })
      reason = outcome.reason
      status = outcome.status
      content.draft = outcome.draft
      content.draftSource = outcome.draftSource
      content.draftJa = outcome.draftSource === 'template' && outcome.draft ? outcome.draftJa : undefined
      content.pendingReply = outcome.pendingReply
      content.replySupport = outcome.replySupport
      content.faqResolution = outcome.faqResolution
      content.questionReasons = outcome.questionReasons
      content.notificationIntent = outcome.notificationIntent
      content.notificationIntentInContext = outcome.notificationIntentInContext
      if (outcome.final && p) content.evaluationKey = await evaluationKey(this.env, c, messageId, p)
    } catch (error) {
      if (hostDetected) throw error
      if (error instanceof ManagedError && error.code === 'inquiry_dedup_pending') throw error
      // Normal sync retries provider I/O; an approved intake window keeps a durable review instead.
      const providerFailure =
        error instanceof ManagedError &&
        error.status === 503 &&
        ['gmail_api_failed', 'gmail_unauthorized'].includes(error.code)
      if (providerFailure && !live) throw error
      reason = providerFailure ? 'live_mail_unavailable' : 'mail_or_context_invalid'
      status = 'review'
      content.draft = ''
      content.draftSource = 'none'
      content.draftJa = undefined
      outcome = null
    }
    // What the system prepared, kept encrypted with the mail to measure later human edits.
    content.preparedDraft = content.draft
    content.preparedDraftSource = content.draftSource
    const item: Inbox = {
      id,
      tenant_id: c.tenant_id,
      connection_id: c.id,
      message_id: messageId,
      thread_id: metadata.threadId,
      property_id: p?.id ?? null,
      suggested_listing_id: suggested,
      config_revision: p?.config_revision ?? null,
      facts_revision: p?.facts_revision ?? null,
      faq_revision: p?.faq_revision ?? null,
      faq_id: outcome?.faqId ?? null,
      status,
      reason,
      urgent: outcome?.urgent ? 1 : 0,
      content_cipher: await seal(this.env, inboxAad({ tenant_id: c.tenant_id, connection_id: c.id, id }), content),
      decision_json: outcome?.decisionJson ?? null,
      created_at: now,
      expires_at: now + 30 * 86400000,
    }
    let referenceDiagnostic: PredictionDiagnostic | undefined
    const referenceTimings: PredictionTiming[] = []
    let referenceContextCounts:
      { previousGuestTurns: number; previousHostTurns: number; approvedRules: number } | undefined
    if (
      live &&
      !recovery &&
      !conversationLimited &&
      referenceRepliesEnabled(this.env) &&
      this.env.AI &&
      draftOnlyGuarded(this.env) &&
      status === 'review' &&
      !item.urgent
    ) {
      try {
        const admission = await prepareInquiryNotification(this.env, item, content)
        if (admission.referenceEligible) {
          const prepared = await preparePredictionDraft(
            this.env,
            item,
            content,
            providerMessageTime(metadata),
            live,
            diagnostic => {
              referenceDiagnostic = diagnostic
            },
            timing => referenceTimings.push(timing),
          )
          content.predictionReference = prepared.record
          content.referenceDraft = prepared.draft
          referenceContextCounts = prepared.context
          item.content_cipher = await seal(this.env, inboxAad(item), content)
        }
      } catch (error) {
        referenceDiagnostic ??= {
          stage: 'context',
          reason:
            error instanceof Error && error.message === 'reference_changed'
              ? 'reference_changed'
              : 'reference_unavailable',
          calls: 0,
        }
        console.warn(JSON.stringify({ event: 'reference_prediction_failed' }))
      }
    }
    let lineLanguageFailure: { stage: string; reason: string; calls: number } | undefined
    if (live && !recovery && !conversationLimited && draftOnlyGuarded(this.env) && !item.urgent && p) {
      try {
        const admission = await prepareInquiryNotification(this.env, item, content)
        if (allowsHostLine(admission.decision)) {
          const factsRow = await db(this.env)
            .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
            .bind(p.tenant_id, p.id, p.facts_revision)
            .first<{ facts_cipher: string }>()
          const facts = factsRow
            ? FactsSchema.parse(
                await open(this.env, `facts:${p.tenant_id}:${p.id}:${p.facts_revision}`, factsRow.facts_cipher),
              )
            : {}
          const isCurrent = async () => {
            const current = await connection(this.env, c.id, c.tenant_id)
            const scope = await runtimeScope(this.env, current)
            return (
              current.status === 'active' &&
              !!scope &&
              !scope.beta.paused &&
              Date.now() >= scope.after * 1000 &&
              Date.now() < scope.before * 1000 &&
              (await liveScopeKey(scope)) === (await liveScopeKey(live))
            )
          }
          // A Japanese FAQ reply to a guest who wrote another language gets a read-back translation beside it.
          try {
            content.replyTranslation = await prepareReplyTranslation(
              this.env,
              c.tenant_id,
              content,
              await faqs(this.env, p),
              facts,
              isCurrent,
            )
          } catch {
            content.replyTranslation = undefined
          }
          if (content.replyTranslation?.status === 'failed')
            console.warn(
              JSON.stringify({ event: 'faq_reply_translation_failed', reason: content.replyTranslation.reason }),
            )
          const preparedLanguage = await prepareLineLanguage(this.env, c.tenant_id, content, p.name, facts, isCurrent)
          const { failure, ...language } = preparedLanguage
          lineLanguageFailure = failure
          content.lineLanguage = language
          item.content_cipher = await seal(this.env, inboxAad(item), content)
          if (content.lineLanguage.status === 'failed')
            console.warn(JSON.stringify({ event: 'line_language_preparation_failed', failure: lineLanguageFailure }))
        }
      } catch {
        console.warn(JSON.stringify({ event: 'line_language_preparation_failed' }))
      }
    }
    const notificationQueued = await saveNewInquiry(this.env, c, item, content, metadata, {
      live,
      recovery,
      outcome,
      dedup,
      autoBound,
      referenceDiagnostic,
      referenceContextCounts,
      referenceTimings,
      lineLanguageFailure,
    })
    if (live && content.referenceDraft) {
      this.ctx.waitUntil(
        finishPredictionReview(this.env, item, live).catch(() => {
          console.warn(JSON.stringify({ event: 'reference_review_failed' }))
        }),
      )
    }
    if (live && !recovery) await observeReferenceReplyShadow(this.env, item, content)
    await reconcileInboxHostReply(this.env, item)
    // Gmail can deliver the host notice before the older guest message. Once
    // both are saved, use provider chronology rather than arrival order.
    if (
      live &&
      ['review', 'draft_only'].includes(item.status) &&
      item.reason !== 'no_request_detected' &&
      !item.urgent
    ) {
      try {
        const host = await db(this.env)
          .prepare(
            `SELECT h.connection_id,h.message_id FROM airbnb_message_links g
          JOIN airbnb_message_links h ON h.tenant_id=g.tenant_id AND h.conversation_hash=g.conversation_hash
          WHERE g.tenant_id=? AND g.inbox_id=? AND g.speaker='guest' AND h.speaker='host'
          AND h.sent_at>g.sent_at AND h.expires_at>? ORDER BY h.sent_at DESC,h.id DESC LIMIT 1`,
          )
          .bind(c.tenant_id, item.id, Date.now())
          .first<{ connection_id: string; message_id: string }>()
        if (host) {
          const hostConnection = await this.resolve(host.connection_id, c.tenant_id)
          await this.matchHostNotice(
            hostConnection,
            host.message_id,
            (await runtimeScope(this.env, hostConnection)) ?? undefined,
            item.id,
            false,
            true,
          )
        }
      } catch (error) {
        await audit(this.env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          inboxId: item.id,
          event: 'host_faq_learning_failed',
          actorId: 'system',
          result: 'retained',
          decision: { failureKind: failureKind(error) },
        }).catch(() => {})
      }
    }
    await observePipeline('mail_saved', c, {
      messageId,
      receivedAtMs: content.internalDate,
      route: content.draft ? 'draft_and_notify' : 'notify_only',
    })
    if (notificationQueued) this.wakeNotifications(c.tenant_id)
    if (status === 'auto_ready') await this.sendInternal(c, gmail, item, null)
  }
  private async matchHostNotice(
    c: Connection,
    messageId: string,
    live?: LiveScope,
    onlyInbox?: string,
    retryLearningOnly = false,
    allowLearning = onlyInbox === undefined,
  ) {
    if (!live || live.beta.paused || !draftOnlyGuarded(this.env) || this.env.SEMANTIC_FAQ_ENABLED !== 'true') return
    const scope: JudgmentScope = {
      reviewOnly: false,
      recovery: false,
      allowSend: false,
      live,
      modelBudget: { used: 0 },
    }
    try {
      await matchStoredHostReplies(
        this.env,
        c,
        messageId,
        judgmentFetch(this.env, c, scope, () => {}),
        live,
        onlyInbox,
      )
    } catch (error) {
      // Advisory matching must not interrupt ingestion of an already saved host reply.
      await audit(this.env, {
        tenantId: c.tenant_id,
        connectionId: c.id,
        event: 'host_coverage_failed',
        actorId: 'system',
        result: 'retained',
        decision: { failureKind: failureKind(error) },
      }).catch(() => console.warn(JSON.stringify({ event: 'managed_host_coverage_audit_failed' })))
      if (onlyInbox) throw error
    }
    const saved = await hostNoticeAlreadySaved(this.env, c, messageId)
    if (saved?.conversation_hash) await reconcileHostReply(this.env, c.tenant_id, saved.conversation_hash)
    if (allowLearning) {
      try {
        await recordHostFeedback(
          this.env,
          c,
          messageId,
          judgmentFetch(this.env, c, scope, () => {}),
          live,
          retryLearningOnly,
        )
      } catch {
        console.warn(JSON.stringify({ event: 'host_feedback_failed' }))
      }
      try {
        await learnStoredHostReply(
          this.env,
          c,
          messageId,
          judgmentFetch(this.env, c, scope, () => {}),
          live,
          retryLearningOnly,
        )
      } catch (error) {
        await audit(this.env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          event: 'host_faq_learning_failed',
          actorId: 'system',
          result: 'retained',
          decision: { failureKind: failureKind(error) },
        }).catch(() => {})
      }
    }
  }
  retryHostFaqLearning(id: string): Promise<RpcResult> {
    return this.execute(async () => {
      if (!hostFaqLearningEnabled(this.env)) return
      if (!this.ctx.id.equals(this.env.MAILBOX.idFromName(hostFaqRetryObjectName(id))))
        fail('mailbox_identity_mismatch', 403)
      const c = await connection(this.env, id)
      if (c.status !== 'active') return
      await requireAllowedHash(this.env, c.email_hash, false, c.tenant_id)
      const live = await runtimeScope(this.env, c)
      if (!live || live.beta.paused) return
      requireLiveConnection(live, c)
      const messages = await dueHostFaqMessages(this.env, c, Date.now())
      for (const { message_id } of messages) {
        const scope: JudgmentScope = {
          reviewOnly: false,
          recovery: false,
          allowSend: false,
          live,
          modelBudget: { used: 0 },
        }
        await learnStoredHostReply(
          this.env,
          c,
          message_id,
          judgmentFetch(this.env, c, scope, () => {}),
          live,
          true,
        )
      }
    })
  }
  checkHostReply(auth: Auth, id: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id),
        c = await this.resolve(item.connection_id, auth.tenantId)
      const live = await runtimeScope(this.env, c)
      if (!live || live.beta.paused || Date.now() >= live.before * 1000) fail('live_review_expired', 409)
      const link = await db(this.env)
        .prepare(
          "SELECT h.connection_id,h.message_id,h.received_at FROM airbnb_message_links g JOIN airbnb_message_links h ON h.tenant_id=g.tenant_id AND h.conversation_hash=g.conversation_hash AND h.speaker='host' AND h.sent_at>g.sent_at JOIN connections c ON c.tenant_id=h.tenant_id AND c.id=h.connection_id AND c.status='active' WHERE g.tenant_id=? AND g.inbox_id=? AND g.speaker='guest' AND g.expires_at>? AND h.expires_at>? AND h.sent_at<=? AND h.received_at<=? ORDER BY h.sent_at DESC,h.id DESC LIMIT 1",
        )
        .bind(auth.tenantId, id, Date.now(), Date.now(), Date.now(), Date.now())
        .first<{ connection_id: string; message_id: string; received_at: number }>()
      if (!link) fail('host_notice_invalid', 409)
      const hostConnection = await connection(this.env, link.connection_id, auth.tenantId)
      const hostLive = await runtimeScope(this.env, hostConnection)
      if (!hostLive || hostLive.beta.paused || Date.now() >= hostLive.before * 1000) fail('live_review_expired', 409)
      if (link.received_at < hostLive.after * 1000 || link.received_at >= hostLive.before * 1000)
        fail('host_notice_invalid', 409)
      await this.matchHostNotice(hostConnection, link.message_id, hostLive, id)
    })
  }
  saveTemplateDraft(auth: Auth, id: string, faqId: string, expectedConfigRevision: number): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id)
      await this.resolve(item.connection_id, auth.tenantId)
      const options = await templateDraftOptions(this.env, item)
      if (options.configRevision !== expectedConfigRevision) fail('version_conflict', 409)
      const selected = options.templates.find(t => t.faqId === faqId)
      if (!selected) fail('template_not_available', 404)
      const content = ContentSchema.parse(await open(this.env, inboxAad(item), item.content_cipher!))
      content.draft = selected.preview
      content.draftSource = 'template'
      content.draftJa = undefined
      const cipher = await seal(this.env, inboxAad(item), content),
        now = Date.now()
      const edits = content.preparedDraft === undefined ? null : draftEditPermille(content.preparedDraft, content.draft)
      const changed = await db(this.env).batch([
        db(this.env)
          .prepare(
            `UPDATE inbox SET content_cipher=?,faq_id=?,decision_json=NULL,status='review',reason='human_template_selected'
        WHERE tenant_id=? AND id=? AND content_cipher=? AND status IN ('review','draft_only','auto_ready') AND expires_at>?
        AND EXISTS(SELECT 1 FROM properties WHERE tenant_id=? AND id=? AND config_revision=? AND facts_revision=? AND faq_revision=?)`,
          )
          .bind(
            cipher,
            faqId,
            auth.tenantId,
            id,
            item.content_cipher,
            now,
            auth.tenantId,
            options.propertyId,
            options.configRevision,
            options.factsRevision,
            options.faqRevision,
          ),
        db(this.env)
          .prepare(
            `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,faq_revision,config_revision,facts_revision,decision_json,result,created_at)
        SELECT ?,?,?,?,?, 'template_draft_saved',?,?,?,?,?,'human_review_required',?
        WHERE EXISTS(SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=?)`,
          )
          .bind(
            crypto.randomUUID(),
            auth.tenantId,
            options.propertyId,
            item.connection_id,
            id,
            auth.userId,
            options.faqRevision,
            options.configRevision,
            options.factsRevision,
            JSON.stringify({ source: 'human_template', faqId, aiAssessed: false }),
            now,
            auth.tenantId,
            id,
            cipher,
          ),
        savedReplyStatement(this.env, item, cipher, now, edits),
      ])
      if (changed[0].meta.changes !== 1) fail('version_changed', 409)
    })
  }
  saveDraft(auth: Auth, id: string, body: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id)
      await this.resolve(item.connection_id, auth.tenantId)
      if (
        !['review', 'draft_only', 'auto_ready'].includes(item.status) ||
        !item.content_cipher ||
        item.expires_at <= Date.now()
      )
        fail('draft_state_locked', 409)
      if (typeof body !== 'string' || body.length > 4000) fail('draft_rejected', 400)
      const content = ContentSchema.parse(await open(this.env, inboxAad(item), item.content_cipher))
      const holding = content.draftSource === 'provisional' && body.trim() === content.draft.trim()
      const pending = holding || !!content.replySupport?.reviewParts?.length
      content.draft = body.trim() ? body : ''
      content.draftSource = content.draft ? (holding ? 'provisional' : 'human') : 'none'
      const cipher = await seal(this.env, inboxAad(item), content)
      // Saving is never approval: invalidate auto readiness, and never construct a Gmail client.
      // An emptied draft is not a response. The edit ratio is computed here from decrypted text.
      await db(this.env).batch([
        db(this.env)
          .prepare('UPDATE inbox SET content_cipher=?,status=?,reason=? WHERE tenant_id=? AND id=?')
          .bind(
            cipher,
            item.status === 'draft_only' ? 'draft_only' : 'review',
            pending ? item.reason : 'human_draft_saved',
            auth.tenantId,
            id,
          ),
        auditStatement(this.env, {
          tenantId: auth.tenantId,
          connectionId: item.connection_id,
          inboxId: id,
          propertyId: item.property_id,
          event: 'draft_edited',
          actorId: auth.userId,
          result: 'saved_only',
          faqRevision: item.faq_revision,
          configRevision: item.config_revision,
          factsRevision: item.facts_revision,
        }),
        ...(content.draft
          ? [
              savedReplyStatement(
                this.env,
                item,
                cipher,
                Date.now(),
                content.preparedDraft === undefined ? null : draftEditPermille(content.preparedDraft, content.draft),
              ),
            ]
          : []),
      ])
    })
  }
  // A person replied outside the app or decided no reply is needed. Closing is a
  // human decision only: no Gmail, AI, LINE or send claim, and a repeat is a no-op.
  markHandled(
    auth: Auth,
    id: string,
    expectedSharedWorkRevision?: number,
    confirmSharedWorkDone = false,
  ): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id)
      await this.resolve(item.connection_id, auth.tenantId)
      if (item.status === 'closed') return
      if (!['review', 'draft_only', 'auto_ready'].includes(item.status) || item.expires_at <= Date.now())
        fail('draft_state_locked', 409)
      const now = Date.now(),
        auditId = crypto.randomUUID()
      const shared = await sharedWorkHandledStatements(
        this.env,
        item,
        auth,
        expectedSharedWorkRevision,
        confirmSharedWorkDone,
        auditId,
      )
      const changed = await db(this.env).batch([
        db(this.env)
          .prepare(
            `UPDATE inbox SET status='closed',reason='human_marked_handled' WHERE tenant_id=? AND id=? AND status IN ('review','draft_only','auto_ready') AND expires_at>? AND ${sharedWorkHandledGuard(expectedSharedWorkRevision, confirmSharedWorkDone)}
            AND EXISTS(SELECT 1 FROM memberships m JOIN tenants t ON t.id=m.tenant_id WHERE m.tenant_id=inbox.tenant_id AND m.user_id=? AND m.role IN ('owner','reviewer') AND t.status='active')`,
          )
          .bind(auth.tenantId, id, now, auth.userId),
        db(this.env)
          .prepare(
            `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,faq_revision,config_revision,facts_revision,decision_json,result,created_at)
        SELECT ?,?,?,?,?,'inbox_handled',?,?,?,?,NULL,'closed',? WHERE changes()=1 AND EXISTS(SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND status='closed')`,
          )
          .bind(
            auditId,
            auth.tenantId,
            item.property_id,
            item.connection_id,
            id,
            auth.userId,
            item.faq_revision,
            item.config_revision,
            item.facts_revision,
            now,
            auth.tenantId,
            id,
          ),
        handledStatement(this.env, item, now, auditId),
        ...shared,
      ])
      if (changed[0].meta.changes !== 1) fail('version_changed', 409)
    })
  }
  // The verified LINE recipient of this mailbox answered a card's "対応済みにする". The signed
  // webhook found the inquiry through the recipient's hash; recheck it here under the mutex.
  markHandledFromLine(tenantId: string, id: string, recipientHash: string): Promise<RpcResult> {
    return this.execute(async () => {
      const item = await inbox(this.env, tenantId, id)
      await this.resolve(item.connection_id, tenantId)
      const linked = await db(this.env)
        .prepare(
          `SELECT 1 WHERE EXISTS(SELECT 1 FROM mailbox_settings s WHERE s.tenant_id=? AND s.connection_id=? AND s.line_hash=?
          AND NOT EXISTS(SELECT 1 FROM notification_settings n WHERE n.tenant_id=s.tenant_id)) OR EXISTS(
          SELECT 1 FROM notification_recipients r WHERE r.tenant_id=? AND r.line_hash=? AND r.line_enabled=1 AND r.deleted_at IS NULL)`,
        )
        .bind(tenantId, item.connection_id, recipientHash, tenantId, recipientHash)
        .first()
      if (!linked) fail('line_recipient_mismatch', 403)
      if (item.status === 'closed') return
      if (!['review', 'draft_only', 'auto_ready'].includes(item.status) || item.expires_at <= Date.now())
        fail('draft_state_locked', 409)
      const now = Date.now(),
        auditId = crypto.randomUUID()
      const changed = await db(this.env).batch([
        db(this.env)
          .prepare(
            `UPDATE inbox SET status='closed',reason='human_marked_handled' WHERE tenant_id=? AND id=? AND status IN ('review','draft_only','auto_ready') AND expires_at>? AND NOT ${sharedWorkPendingSql()}`,
          )
          .bind(tenantId, id, now),
        // Audited only when this request closed it, like the app's own button.
        db(this.env)
          .prepare(
            `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,faq_revision,config_revision,facts_revision,decision_json,result,created_at)
        SELECT ?,?,?,?,?,'inbox_handled','line:recipient',?,?,?,NULL,'closed',? WHERE changes()=1 AND EXISTS(SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND status='closed')`,
          )
          .bind(
            auditId,
            tenantId,
            item.property_id,
            item.connection_id,
            id,
            item.faq_revision,
            item.config_revision,
            item.facts_revision,
            now,
            tenantId,
            id,
          ),
        handledStatement(this.env, item, now, auditId),
      ])
      if (changed[0].meta.changes !== 1) fail('version_changed', 409)
    })
  }
  approve(auth: Auth, id: string, body?: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id),
        c = await this.resolve(item.connection_id, auth.tenantId)
      if (!['review', 'draft_only', 'auto_ready'].includes(item.status)) fail('send_state_locked', 409)
      if (!sendReleased(this.env)) fail('send_release_closed', 409)
      if (!item.property_id || (await property(this.env, auth.tenantId, item.property_id)).mode === 'draft_only')
        fail('draft_only', 409)
      if (body !== undefined) {
        if (
          !body.trim() ||
          body.length > 4000 ||
          !item.content_cipher ||
          !['review', 'draft_only'].includes(item.status)
        )
          fail('draft_rejected', 409)
        const content = ContentSchema.parse(await open(this.env, inboxAad(item), item.content_cipher))
        content.draft = body
        content.draftSource = 'human'
        const updated = await seal(this.env, inboxAad(item), content)
        await db(this.env).batch([
          db(this.env)
            .prepare('UPDATE inbox SET content_cipher=? WHERE tenant_id=? AND id=?')
            .bind(updated, auth.tenantId, id),
          auditStatement(this.env, {
            tenantId: auth.tenantId,
            connectionId: c.id,
            inboxId: id,
            propertyId: item.property_id,
            event: 'draft_edited',
            actorId: auth.userId,
            result: 'human',
          }),
        ])
        item.content_cipher = updated
      }
      await this.sendInternal(c, await this.client(c), item, auth)
    })
  }
  bindProperty(auth: Auth, id: string, propertyId: string, rememberListing = false): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id)
      const c = await this.resolve(item.connection_id, auth.tenantId)
      if (!['review', 'draft_only'].includes(item.status) || !item.content_cipher || item.expires_at <= Date.now())
        fail('binding_not_allowed', 409)
      const p = await property(this.env, auth.tenantId, propertyId)
      const existing = await db(this.env)
        .prepare('SELECT property_id FROM thread_bindings WHERE tenant_id=? AND connection_id=? AND thread_id=?')
        .bind(auth.tenantId, item.connection_id, item.thread_id)
        .first<{ property_id: string }>()
      if (existing && existing.property_id !== propertyId) fail('thread_already_bound', 409)
      const content = ContentSchema.parse(await open(this.env, inboxAad(item), item.content_cipher))
      const reparsed = structuredViews(content.body, content.structure).issues.includes('translation_order_unconfirmed')
      if (reparsed)
        content.structure = structureNotification(content.body.split('\n'), content.structure?.warnings ?? [])
      // On request, the listing this notification links to is registered for the chosen property,
      // so later conversations about it are bound without asking. A registered listing never moves.
      if (rememberListing) {
        if (!content.listingId) fail('listing_unknown', 409)
        const holder = await db(this.env)
          .prepare('SELECT id FROM properties WHERE tenant_id=? AND external_listing_id=?')
          .bind(auth.tenantId, content.listingId)
          .first<{ id: string }>()
        if (holder ? holder.id !== p.id : p.external_listing_id !== null) fail('listing_registration_conflict', 409)
        if (!holder) {
          let registered
          try {
            registered = await db(this.env).batch([
              db(this.env)
                .prepare(
                  'UPDATE properties SET external_listing_id=? WHERE tenant_id=? AND id=? AND external_listing_id IS NULL',
                )
                .bind(content.listingId, auth.tenantId, p.id),
              db(this.env)
                .prepare(
                  `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,result,created_at)
              SELECT ?,?,?,?,?,'listing_registered',?,'confirmation',? WHERE EXISTS(SELECT 1 FROM properties WHERE tenant_id=? AND id=? AND external_listing_id=?)`,
                )
                .bind(
                  crypto.randomUUID(),
                  auth.tenantId,
                  p.id,
                  item.connection_id,
                  id,
                  auth.userId,
                  Date.now(),
                  auth.tenantId,
                  p.id,
                  content.listingId,
                ),
            ])
          } catch (error) {
            if (/UNIQUE/i.test(String(error))) fail('listing_registration_conflict', 409)
            throw error
          }
          if (registered[0].meta.changes !== 1) fail('listing_registration_conflict', 409)
        }
      }
      const key = await evaluationKey(this.env, c, item.message_id, p)
      // Repeating the confirmation for the same message, property and versions reuses the completed judgment.
      if (
        !reparsed &&
        existing &&
        item.property_id === p.id &&
        item.config_revision === p.config_revision &&
        item.facts_revision === p.facts_revision &&
        item.faq_revision === p.faq_revision &&
        content.evaluationKey === key
      )
        return
      content.draft = ''
      content.draftSource = 'none'
      content.preparedDraft = ''
      delete content.evaluationKey
      delete content.pendingReply
      delete content.preparedDraftSource
      delete content.replySupport
      delete content.faqResolution
      delete content.draftJa
      delete content.replyTranslation
      const bound = await seal(this.env, inboxAad(item), content)
      const binding = await db(this.env).batch([
        db(this.env)
          .prepare(
            'INSERT INTO thread_bindings(tenant_id,connection_id,thread_id,property_id,approved_by,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
          )
          .bind(auth.tenantId, item.connection_id, item.thread_id, propertyId, auth.userId, Date.now()),
        db(this.env)
          .prepare(
            "UPDATE inbox SET property_id=?,config_revision=?,facts_revision=?,faq_revision=?,faq_id=NULL,decision_json=NULL,content_cipher=?,status='review',reason='property_confirmed' WHERE tenant_id=? AND id=? AND content_cipher=?",
          )
          .bind(
            propertyId,
            p.config_revision,
            p.facts_revision,
            p.faq_revision,
            bound,
            auth.tenantId,
            id,
            item.content_cipher,
          ),
        auditStatement(this.env, {
          tenantId: auth.tenantId,
          propertyId,
          connectionId: item.connection_id,
          inboxId: id,
          event: 'property_confirmed',
          actorId: auth.userId,
          result: 'review',
          faqRevision: p.faq_revision,
          configRevision: p.config_revision,
          factsRevision: p.facts_revision,
        }),
      ])
      if (binding[1].meta.changes !== 1) fail('version_changed', 409)
      // Judge the stored message for exactly this property version. A re-judgment never sends,
      // creates a Gmail draft, reads Gmail again or re-notifies an item that was already notified.
      const configured = await runtimeScope(this.env, c)
      const live =
        configured &&
        configured.connectionId === c.id &&
        configured.tenantId === c.tenant_id &&
        configured.emailHash === c.email_hash &&
        content.internalDate >= configured.after * 1000 &&
        content.internalDate < configured.before * 1000
          ? configured
          : undefined
      // Outside its approved window a stored message is checked without AI.
      const reviewOnly = !live && betaEnabled(this.env)
      const outcome = await judgeMailboxInquiry(this.env, c, content, p, {
        reviewOnly,
        recovery: false,
        live,
        allowSend: false,
      })
      content.draft = outcome.draft
      content.draftSource = outcome.draftSource
      content.preparedDraft = outcome.draft
      content.pendingReply = outcome.pendingReply
      content.replySupport = outcome.replySupport
      content.faqResolution = outcome.faqResolution
      content.questionReasons = outcome.questionReasons
      content.notificationIntent = outcome.notificationIntent
      content.notificationIntentInContext = outcome.notificationIntentInContext
      content.preparedDraftSource = content.draftSource
      if (outcome.final) content.evaluationKey = key
      const judged = await seal(this.env, inboxAad(item), content),
        now = Date.now()
      const decision = {
        policyVersion: POLICY_VERSION,
        draftPolicyVersion: DRAFT_POLICY_VERSION,
        trigger: 'property_confirmed',
        requestedBy: auth.userId,
        assessment: outcome.send,
        draftAssessment: outcome.draftAssessment,
        ...(outcome.notificationIntent ? { notificationIntent: outcome.notificationIntent } : {}),
        ...(outcome.notificationIntentInContext
          ? { notificationIntentInContext: outcome.notificationIntentInContext }
          : {}),
        ...(outcome.failureKind ? { jevFailure: outcome.failureKind } : {}),
        ...(outcome.reasonFailure ? { reasonFailure: outcome.reasonFailure } : {}),
      }
      const saved = await db(this.env).batch([
        db(this.env)
          .prepare(
            `UPDATE inbox SET content_cipher=?,status=?,reason=?,urgent=?,faq_id=?,decision_json=?
        WHERE tenant_id=? AND id=? AND content_cipher=? AND status='review' AND property_id=? AND config_revision=? AND facts_revision=? AND faq_revision=? AND expires_at>?
        AND EXISTS(SELECT 1 FROM properties WHERE tenant_id=? AND id=? AND config_revision=? AND facts_revision=? AND faq_revision=?)`,
          )
          .bind(
            judged,
            outcome.status === 'auto_ready' ? 'review' : outcome.status,
            outcome.reason,
            outcome.urgent ? 1 : 0,
            outcome.faqId,
            outcome.decisionJson,
            auth.tenantId,
            id,
            bound,
            p.id,
            p.config_revision,
            p.facts_revision,
            p.faq_revision,
            now,
            auth.tenantId,
            p.id,
            p.config_revision,
            p.facts_revision,
            p.faq_revision,
          ),
        db(this.env)
          .prepare(
            `INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,faq_revision,config_revision,facts_revision,decision_json,result,created_at)
        SELECT ?,?,?,?,?,'decision',?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=?)`,
          )
          .bind(
            crypto.randomUUID(),
            auth.tenantId,
            p.id,
            c.id,
            id,
            outcome.jevAttempted ? 'system:jev' : reviewOnly ? 'system:validation' : 'system:rules',
            p.faq_revision,
            p.config_revision,
            p.facts_revision,
            JSON.stringify(decision),
            outcome.reason,
            now,
            auth.tenantId,
            id,
            judged,
          ),
      ])
      if (saved[0].meta.changes !== 1) fail('version_changed', 409)
    })
  }
  private async sendInternal(c: Connection, gmail: GmailClient, item: Inbox, auth: Auth | null): Promise<void> {
    if (
      !sendReleased(this.env) ||
      !item.property_id ||
      !item.content_cipher ||
      item.expires_at <= Date.now() ||
      !['review', 'draft_only', 'auto_ready'].includes(item.status)
    )
      return this.review(item, 'send_not_enabled')
    if (auth) await this.reauthorize(auth, ['owner', 'reviewer'])
    const p = await property(this.env, c.tenant_id, item.property_id)
    if (p.mode === 'draft_only') return this.review(item, 'draft_only')
    if (
      p.config_revision !== item.config_revision ||
      p.facts_revision !== item.facts_revision ||
      p.faq_revision !== item.faq_revision
    )
      return this.review(item, 'version_changed')
    const binding = await db(this.env)
      .prepare('SELECT property_id FROM thread_bindings WHERE tenant_id=? AND connection_id=? AND thread_id=?')
      .bind(c.tenant_id, c.id, item.thread_id)
      .first<{ property_id: string }>()
    if (binding?.property_id !== p.id) return this.review(item, 'property_binding_changed')
    const content = ContentSchema.parse(await open(this.env, inboxAad(item), item.content_cipher))
    if (!content.authenticated || !content.replyTo || !content.draft.trim())
      return this.review(item, 'reply_context_invalid')
    if (!auth) {
      if (item.status !== 'auto_ready' || !item.decision_json || content.draftSource !== 'template')
        return this.review(item, 'auto_not_eligible')
      const active = await faqs(this.env, p),
        faq = active.find(f => f.id === item.faq_id)
      const row = await db(this.env)
        .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
        .bind(c.tenant_id, p.id, p.facts_revision)
        .first<{ facts_cipher: string }>()
      if (!row) return this.review(item, 'facts_unconfirmed')
      const facts = FactsSchema.parse(
        await open(this.env, `facts:${c.tenant_id}:${p.id}:${p.facts_revision}`, row.facts_cipher),
      )
      const assessment = AssessmentSchema.parse(JSON.parse(item.decision_json))
      const decision = decideManaged({ env: this.env, p, facts, faq, assessment, body: content.body })
      if (decision.action !== 'auto_ready' || decision.draft !== content.draft)
        return this.review(item, 'auto_gate_changed')
    }
    const source = await gmail.message(item.message_id),
      thread = await gmail.thread(item.thread_id)
    if (
      source.threadId !== item.thread_id ||
      !authenticatedAirbnb(source) ||
      source.labelIds.includes('SENT') ||
      source.labelIds.includes('DRAFT')
    )
      return this.review(item, 'source_changed')
    // Any newer inbound or outbound email makes this approval stale. Equal timestamps are also treated conservatively.
    if (
      thread.id !== item.thread_id ||
      !thread.messages.some(m => m.id === item.message_id) ||
      thread.messages.some(m => m.id !== item.message_id && Number(m.internalDate) >= Number(source.internalDate))
    )
      return this.review(item, 'thread_changed')
    const target = relayAddress(singleHeader(source, 'reply-to'))
    if (
      target !== content.replyTo ||
      singleHeader(source, 'message-id') !== content.rfcMessageId ||
      singleHeader(source, 'subject') !== content.subject
    )
      return this.review(item, 'reply_headers_changed')
    const from = z.email().parse(await open(this.env, `email:${c.tenant_id}:${c.id}`, c.email_cipher))
    if ((await hash(from.toLowerCase())) !== c.email_hash) fail('mailbox_address_mismatch', 409)
    const sendId = await hash(`${c.id}:${item.message_id}`)
    const reply = buildReply({
      from,
      replyTo: target,
      threadId: item.thread_id,
      subject: content.subject,
      rfcMessageId: content.rfcMessageId,
      references: headerValues(source, 'references').join(' '),
      body: content.draft,
      sendId,
    })
    if (!(await quota(this.env, c.tenant_id, 'send_attempts', 100))) return this.review(item, 'send_quota')
    await audit(this.env, {
      tenantId: c.tenant_id,
      connectionId: c.id,
      inboxId: item.id,
      propertyId: p.id,
      event: 'send_authorized',
      actorId: auth?.userId ?? 'system:auto',
      result: auth ? 'manual' : 'auto',
      faqRevision: p.faq_revision,
      configRevision: p.config_revision,
      factsRevision: p.facts_revision,
      decision: item.decision_json ? JSON.parse(item.decision_json) : null,
    })
    if (!(await reserveSend(this.ctx.storage, item.message_id, item.thread_id, sendId)))
      return this.review(item, 'send_already_claimed')
    // This conditional transition is the authorization linearization point for property configuration.
    const claimed = await db(this.env)
      .prepare(
        `UPDATE inbox SET status='sending',reason='send_claimed' WHERE tenant_id=? AND id=? AND status IN ('review','draft_only','auto_ready')
      AND EXISTS(SELECT 1 FROM properties WHERE tenant_id=? AND id=? AND config_revision=? AND facts_revision=? AND faq_revision=? AND mode<>'draft_only')
      AND EXISTS(SELECT 1 FROM connections c JOIN tenants t ON t.id=c.tenant_id WHERE c.tenant_id=? AND c.id=? AND c.status IN ('active','degraded') AND t.status='active')
      AND (?=1 OR EXISTS(SELECT 1 FROM sessions s JOIN memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id
        WHERE s.token_hash=? AND s.tenant_id=? AND s.user_id=? AND s.expires_at>? AND m.role IN ('owner','reviewer'))) RETURNING id`,
      )
      .bind(
        c.tenant_id,
        item.id,
        c.tenant_id,
        p.id,
        p.config_revision,
        p.facts_revision,
        p.faq_revision,
        c.tenant_id,
        c.id,
        auth ? 0 : 1,
        auth?.sessionHash ?? '',
        c.tenant_id,
        auth?.userId ?? '',
        Date.now(),
      )
      .first()
    if (!claimed) {
      await finishSend(this.ctx.storage, item.message_id, item.thread_id, 'unknown')
      return this.review(item, 'send_claim_aborted')
    }
    try {
      const result = await gmail.send(reply)
      if (result.threadId !== item.thread_id) throw new Error('send_thread_mismatch')
      await finishSend(this.ctx.storage, item.message_id, item.thread_id, 'sent')
      await db(this.env).batch([
        db(this.env)
          .prepare("UPDATE inbox SET status='sent',reason='gmail_sent' WHERE tenant_id=? AND id=?")
          .bind(c.tenant_id, item.id),
        auditStatement(this.env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          inboxId: item.id,
          propertyId: p.id,
          event: 'send_result',
          actorId: auth?.userId ?? 'system:auto',
          result: 'sent',
          faqRevision: p.faq_revision,
          configRevision: p.config_revision,
          factsRevision: p.facts_revision,
        }),
      ])
    } catch {
      await finishSend(this.ctx.storage, item.message_id, item.thread_id, 'unknown')
      await db(this.env).batch([
        db(this.env)
          .prepare("UPDATE inbox SET status='send_unknown',reason='gmail_result_unknown' WHERE tenant_id=? AND id=?")
          .bind(c.tenant_id, item.id),
        auditStatement(this.env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          inboxId: item.id,
          propertyId: p.id,
          event: 'send_result',
          actorId: auth?.userId ?? 'system:auto',
          result: 'unknown',
          faqRevision: p.faq_revision,
          configRevision: p.config_revision,
          factsRevision: p.facts_revision,
        }),
      ])
    }
  }
  private async review(item: Inbox, reason: string): Promise<void> {
    await db(this.env)
      .prepare(
        "UPDATE inbox SET status=CASE WHEN status IN ('sent','send_unknown','sending') THEN status ELSE 'review' END,reason=? WHERE tenant_id=? AND id=?",
      )
      .bind(reason, item.tenant_id, item.id)
      .run()
  }
  reconcile(auth: Auth, id: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner', 'reviewer'])
      const item = await inbox(this.env, auth.tenantId, id),
        c = await this.resolve(item.connection_id, auth.tenantId)
      if (!['sending', 'send_unknown'].includes(item.status)) fail('reconcile_not_needed', 409)
      await this.reconcileInternal(c, await this.client(c), item)
    })
  }
  private async reconcileInternal(c: Connection, gmail: GmailClient, item: Inbox): Promise<void> {
    const claim = await this.ctx.storage.get<SendClaim>(`send:${item.message_id}`)
    if (!claim) {
      await this.review(item, 'send_ledger_missing')
      return
    }
    const thread = await gmail.thread(item.thread_id)
    const found = thread.messages.some(
      m => m.labelIds.includes('SENT') && headerValues(m, 'message-id').includes(`<${claim.sendId}@managed.invalid>`),
    )
    await db(this.env).batch([
      db(this.env)
        .prepare('UPDATE inbox SET status=?,reason=? WHERE tenant_id=? AND id=?')
        .bind(
          found ? 'sent' : 'send_unknown',
          found ? 'sent_reconciled' : 'gmail_result_unknown',
          c.tenant_id,
          item.id,
        ),
      auditStatement(this.env, {
        tenantId: c.tenant_id,
        connectionId: c.id,
        inboxId: item.id,
        event: 'send_reconciled',
        actorId: 'system',
        result: found ? 'sent' : 'unknown',
      }),
    ])
    // Even a successful reconciliation does not automatically reopen a previously ambiguous thread.
  }
  reconnect(auth: Auth, refreshToken: string, email: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner'])
      // The name is checked against the connection resolved from the caller's current organization.
      const rows = await db(this.env)
        .prepare('SELECT * FROM connections WHERE tenant_id=? AND email_hash=?')
        .bind(auth.tenantId, await hash(email))
        .first<Connection>()
      if (!rows) fail('connection_not_found', 404)
      const c = await this.resolve(rows.id, auth.tenantId)
      await db(this.env).batch([
        db(this.env)
          .prepare("UPDATE connections SET token_cipher=?,status='active',last_error=NULL WHERE tenant_id=? AND id=?")
          .bind(await seal(this.env, connectionAad(c), { refresh_token: refreshToken }), c.tenant_id, c.id),
        auditStatement(this.env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          event: 'gmail_reconnected',
          actorId: auth.userId,
          result: 'active',
        }),
      ])
      await this.ctx.storage.delete(['history', SCAN_KEY])
      await this.env.JOBS.send({ connectionId: c.id })
    })
  }
  disconnect(auth: Auth, id: string, purge = false): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner'], purge)
      const c = await this.resolve(id, auth.tenantId)
      let revokeFailed = false
      const saved = c.token_cipher
        ? z.object({ refresh_token: z.string() }).parse(await open(this.env, connectionAad(c), c.token_cipher))
        : null
      try {
        const gmail = await this.client(c)
        await gmail.stop()
      } catch {
        revokeFailed = true
      }
      if (saved) {
        try {
          const ok = await withTimeout(10000, async signal => {
            const r = await fetch('https://oauth2.googleapis.com/revoke', {
              method: 'POST',
              signal,
              redirect: 'manual',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ token: saved.refresh_token }),
            })
            return r.ok
          })
          if (!ok) revokeFailed = true
        } catch {
          revokeFailed = true
        }
      }
      await db(this.env).batch([
        db(this.env)
          .prepare(
            "UPDATE connections SET status='disconnected',token_cipher=NULL,last_error=? WHERE tenant_id=? AND id=?",
          )
          .bind(revokeFailed ? 'revoke_external_required' : null, c.tenant_id, c.id),
        db(this.env)
          .prepare(
            `DELETE FROM inbox WHERE tenant_id=? AND (connection_id=? OR EXISTS(
          SELECT 1 FROM inquiry_sources mine WHERE mine.tenant_id=inbox.tenant_id AND mine.inbox_id=inbox.id AND mine.connection_id=?))
          AND NOT EXISTS(SELECT 1 FROM connections other WHERE other.tenant_id=inbox.tenant_id AND other.status<>'disconnected' AND
          (other.id=inbox.connection_id OR EXISTS(SELECT 1 FROM inquiry_sources s WHERE s.tenant_id=inbox.tenant_id AND s.inbox_id=inbox.id AND s.connection_id=other.id)))`,
          )
          .bind(c.tenant_id, c.id, c.id),
        db(this.env)
          .prepare('DELETE FROM mailbox_settings WHERE tenant_id=? AND connection_id=?')
          .bind(c.tenant_id, c.id),
        db(this.env)
          .prepare(
            `UPDATE line_delivery_reports SET payload_cipher=NULL,mail_state='cancelled' WHERE tenant_id=? AND EXISTS(SELECT 1 FROM json_each(connection_ids) j WHERE j.value=?)`,
          )
          .bind(c.tenant_id, c.id),
        db(this.env)
          .prepare("UPDATE daily_audit_runs SET report_cipher=NULL,mail_state='cancelled' WHERE tenant_id=?")
          .bind(c.tenant_id),
        db(this.env).prepare('UPDATE daily_audit_findings SET details_cipher=NULL WHERE tenant_id=?').bind(c.tenant_id),
        auditStatement(this.env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          event: 'gmail_disconnected',
          actorId: auth.userId,
          result: revokeFailed ? 'revoke_external_required' : 'disconnected',
        }),
      ])
      await this.ctx.storage.delete(SCAN_KEY)
      if (purge) await this.ctx.storage.deleteAll()
    })
  }
  configureUatSheet(auth: Auth, action: 'connect' | 'sync' | 'stop', refresh?: string): Promise<RpcResult> {
    return this.execute(async () => {
      await this.reauthorize(auth, ['owner'])
      if (!this.ctx.id.equals(this.env.MAILBOX.idFromName('uat-sheets:' + auth.tenantId)))
        fail('mailbox_identity_mismatch', 403)
      await this.ctx.storage.put('uatSheetTenant', auth.tenantId)
      if (action === 'stop') {
        await stopUatSheet(this.env, auth)
        await this.ctx.storage.deleteAlarm()
        return
      }
      await requireUatSheetAccess(this.env, auth)
      if (action === 'connect') await saveUatSheetGrant(this.env, auth, refresh ?? '')
      const due = await syncUatSheet(this.env, auth.tenantId)
      if (due !== null) await this.ctx.storage.setAlarm(due)
      else await this.ctx.storage.deleteAlarm()
    })
  }
  auditDaily(tenantId: string): Promise<RpcResult> {
    return this.execute(async () => {
      if (!this.ctx.id.equals(this.env.MAILBOX.idFromName('daily-audit:' + tenantId)))
        fail('mailbox_identity_mismatch', 403)
      await this.ctx.storage.put('dailyAuditTenant', tenantId)
      const due = await auditTenant(this.env, tenantId)
      if (due !== null) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, due))
      else await this.ctx.storage.deleteAlarm()
    })
  }
  flushUatSheet(tenantId: string): Promise<RpcResult> {
    return this.execute(async () => {
      if (!this.ctx.id.equals(this.env.MAILBOX.idFromName('uat-sheets:' + tenantId)))
        fail('mailbox_identity_mismatch', 403)
      await this.ctx.storage.put('uatSheetTenant', tenantId)
      const due = await syncUatSheet(this.env, tenantId)
      if (due !== null) await this.ctx.storage.setAlarm(due)
      else await this.ctx.storage.deleteAlarm()
    })
  }
  scheduleNotifications(tenantId: string): Promise<RpcResult> {
    return this.execute(async () => {
      if (!this.ctx.id.equals(this.env.MAILBOX.idFromName('notifications:' + tenantId)))
        fail('mailbox_identity_mismatch', 403)
      const soon = Date.now() + 1000
      const alarm = await this.ctx.storage.getAlarm()
      if (alarm !== null && alarm <= soon) return
      await this.ctx.storage.put('notificationTenant', tenantId)
      await this.ctx.storage.setAlarm(soon)
    })
  }
  flushNotifications(tenantId: string): Promise<RpcResult> {
    return this.execute(async () => {
      if (!this.ctx.id.equals(this.env.MAILBOX.idFromName('notifications:' + tenantId)))
        fail('mailbox_identity_mismatch', 403)
      await this.ctx.storage.put('notificationTenant', tenantId)
      const due = await flushTenantNotifications(this.env, tenantId)
      if (due !== null) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, due))
      else await this.ctx.storage.deleteAlarm()
    })
  }
  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const startedAt = Date.now()
    const dailyTenant = await this.ctx.storage.get<string>('dailyAuditTenant')
    if (dailyTenant) {
      rpcOutcome(await this.auditDaily(dailyTenant))
      return
    }
    const uatSheetTenant = await this.ctx.storage.get<string>('uatSheetTenant')
    if (uatSheetTenant) {
      rpcOutcome(await this.flushUatSheet(uatSheetTenant))
      return
    }
    const notificationTenant = await this.ctx.storage.get<string>('notificationTenant')
    if (notificationTenant) {
      const result = await this.flushNotifications(notificationTenant)
      const finishedAt = Date.now()
      const scheduledAt = info?.scheduledTime
      if (!result.ok || finishedAt - (scheduledAt ?? startedAt) >= 15000)
        console.warn(
          JSON.stringify({
            event: 'notification_alarm_timing',
            scheduledAt,
            startedAt,
            finishedAt,
            retryCount: info?.retryCount ?? 0,
            ok: result.ok,
          }),
        )
      rpcOutcome(result)
      return
    }
    const entries = await this.ctx.storage.list<number>({ prefix: 'ignored:' })
    const expired = [...entries].filter(([, expires]) => expires <= Date.now()).map(([k]) => k)
    if (expired.length) await this.ctx.storage.delete(expired)
    if (entries.size > expired.length) await this.ctx.storage.setAlarm(Date.now() + 86400000)
  }
}
