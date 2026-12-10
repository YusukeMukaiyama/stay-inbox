import { audit, db } from './db'
import { hash, open, seal, inboxAad } from './crypto'
import { hostNotificationText, structuredViews } from './notification-structure'
import { privateNames, minimizeModelRequest } from './model-privacy'
import { assessHostCoverage, hostCoverageKey, originalParts, coverageStatus } from './question-analysis'
import { failureKind } from './jev'
import { directGuestQuestion, guestQuestionBasis } from './guest-line-policy'
import { ContentSchema, type Content, type Inbox, type ManagedEnv, type Connection } from './types'
interface Notice {
  id: string
  tenant_id: string
  connection_id: string
  message_id: string
  inbox_id: string | null
  conversation_hash: string | null
  listing_id: string | null
  sent_at: number | null
  received_at: number
  content_cipher: string | null
  expires_at: number
}
const aad = (h: Notice) => `airbnb-message:${h.tenant_id}:${h.connection_id}:${h.id}`
export function sentWithinReplyHour(guestReceivedAt: number, hostSentAt: number) {
  return hostSentAt >= guestReceivedAt && hostSentAt - guestReceivedAt <= 3600000
}
export async function airbnbConversation(content: Content): Promise<string | null> {
  const thread = content.airbnbThreadUrl?.match(/^https:\/\/www\.airbnb\.(?:com|jp)\/hosting\/thread\/(\d{1,20})$/)?.[1]
  return content.authenticated && thread && content.listingId
    ? hash(JSON.stringify(['airbnb-conversation-v1', thread, content.listingId]))
    : null
}
export async function checkedHostHistory(
  env: ManagedEnv,
  tenant: string,
  key: string,
  after: number,
  through = Date.now(),
) {
  const now = Date.now()
  const rows = await db(env)
    .prepare(
      "SELECT l.* FROM airbnb_message_links l JOIN connections c ON c.tenant_id=l.tenant_id AND c.id=l.connection_id WHERE l.tenant_id=? AND l.conversation_hash=? AND l.speaker='host' AND l.sent_at>? AND l.sent_at<=? AND l.received_at<=? AND l.expires_at>? AND c.status='active' ORDER BY l.sent_at DESC,l.id DESC LIMIT 21",
    )
    .bind(tenant, key, after, Math.min(through, now), now, now)
    .all<Notice>()
  const latest = rows.results[0]
  if (!latest?.content_cipher) return null
  let latestContent: Content | null = null,
    complete = rows.results.length < 21
  const unique: { time: number; text: string }[] = []
  const names = new Set<string>()
  for (const row of rows.results) {
    try {
      if (!row.content_cipher) {
        complete = false
        continue
      }
      const content = ContentSchema.parse(await open(env, aad(row), row.content_cipher)),
        text = hostNotificationText(content)
      if (!text || (await airbnbConversation(content)) !== key) {
        complete = false
        continue
      }
      if (row.id === latest.id) latestContent = content
      for (const name of privateNames(content)) names.add(name)
      const sameTime = unique.find(x => x.time === row.sent_at)
      if (sameTime && sameTime.text !== text) complete = false
      if (!sameTime) unique.push({ time: row.sent_at!, text })
    } catch {
      complete = false
    }
  }
  if (!latestContent) return null
  if (unique.length > 10) complete = false
  const ordered = unique.sort((a, b) => a.time - b.time)
  return {
    latest: { ...latest, content_cipher: latest.content_cipher },
    sources: rows.results.map(row => ({
      id: row.id,
      cipher: row.content_cipher,
      sentAt: row.sent_at,
      receivedAt: row.received_at,
      expiresAt: row.expires_at,
      connectionId: row.connection_id,
    })),
    content: latestContent,
    names: [...names],
    replies: ordered.map(x => x.text),
    entries: ordered.map(x => ({ text: x.text, sentAt: x.time })),
    complete,
  }
}
export async function storedHostReplyCandidate(env: ManagedEnv, item: Inbox) {
  if (
    item.reason === 'no_request_detected' ||
    !item.content_cipher ||
    item.expires_at <= Date.now() ||
    !['review', 'draft_only'].includes(item.status)
  )
    return null
  const guest = await db(env)
    .prepare(
      "SELECT g.* FROM airbnb_message_links g JOIN properties p ON p.tenant_id=g.tenant_id AND p.id=? AND p.external_listing_id=g.listing_id JOIN connections c ON c.tenant_id=g.tenant_id AND c.id=g.connection_id AND c.status='active' WHERE g.tenant_id=? AND g.inbox_id=? AND g.connection_id=? AND g.speaker='guest' AND g.sent_at IS NOT NULL AND g.expires_at>? ORDER BY g.sent_at DESC,g.id DESC LIMIT 1",
    )
    .bind(item.property_id, item.tenant_id, item.id, item.connection_id, Date.now())
    .first<Notice>()
  if (!guest?.conversation_hash || !guest.sent_at) return null
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher)),
    views = structuredViews(content.body, content.structure)
  if (
    (await airbnbConversation(content)) !== guest.conversation_hash ||
    content.listingId !== guest.listing_id ||
    !views.verified ||
    !views.automationReady
  )
    return null
  const history = await checkedHostHistory(env, item.tenant_id, guest.conversation_hash, guest.sent_at)
  if (!history) return null
  const base = {
    receivedAt: history.latest.received_at,
    assessed: false,
    canRetry: false,
    hostReplies: history.entries,
    matches: [] as { question: string; status: 'answered' | 'unanswered' | 'uncertain' }[],
  }
  if (!history.complete) return base
  const cached = history.content.hostMatches?.find(x => x.inboxId === item.id)
  const key = await hostCoverageKey(views, history.replies)
  const current = cached && cached.sourceKey === (await hash(item.content_cipher)) && cached.contextKey === key
  if (
    !current ||
    !cached.assessment ||
    cached.assessment.contextKey !== key ||
    cached.assessment.partCount !== originalParts(views).length
  )
    return { ...base, canRetry: !current || cached.attempts < 3 }
  return {
    receivedAt: base.receivedAt,
    assessed: true,
    canRetry: false,
    hostReplies: history.entries,
    matches: originalParts(views).flatMap((question, i) => {
      const status = coverageStatus(cached.assessment!, i)
      return status === 'context' ? [] : [{ question, status }]
    }),
  }
}
// Updates only encrypted host-notice metadata. The guest inquiry and its notification source hash stay unchanged.
export async function matchStoredHostReplies(
  env: ManagedEnv,
  c: Connection,
  messageId: string,
  fetchFn: typeof fetch,
  window: { after: number; before: number },
  onlyInbox?: string,
) {
  const notice = await db(env)
    .prepare(
      "SELECT * FROM airbnb_message_links WHERE tenant_id=? AND connection_id=? AND message_id=? AND speaker='host'",
    )
    .bind(c.tenant_id, c.id, messageId)
    .first<Notice>()
  if (
    !notice?.conversation_hash ||
    !notice.sent_at ||
    notice.received_at < window.after * 1000 ||
    notice.received_at >= window.before * 1000 ||
    Date.now() >= window.before * 1000
  )
    return
  const rows = await db(env)
    .prepare(
      "SELECT DISTINCT i.* FROM inbox i JOIN airbnb_message_links g ON g.tenant_id=i.tenant_id AND g.inbox_id=i.id WHERE i.tenant_id=? AND g.conversation_hash=? AND g.speaker='guest' AND g.sent_at IS NOT NULL AND g.sent_at<? AND i.status IN ('review','draft_only') AND i.urgent=0 AND i.reason<>'no_request_detected' AND i.content_cipher IS NOT NULL AND i.expires_at>? AND (? IS NULL OR i.id=?) ORDER BY i.created_at DESC,i.id LIMIT 5",
    )
    .bind(c.tenant_id, notice.conversation_hash, notice.sent_at, Date.now(), onlyInbox ?? null, onlyInbox ?? null)
    .all<Inbox>()
  const allowed = new Set(rows.results.map(x => x.id))
  for (const item of rows.results) {
    const guest = await db(env)
      .prepare(
        "SELECT sent_at,received_at FROM airbnb_message_links WHERE tenant_id=? AND inbox_id=? AND speaker='guest' AND sent_at IS NOT NULL ORDER BY sent_at DESC LIMIT 1",
      )
      .bind(c.tenant_id, item.id)
      .first<{ sent_at: number; received_at: number }>()
    if (!guest) continue
    const history = await checkedHostHistory(env, c.tenant_id, notice.conversation_hash, guest.sent_at)
    if (!history?.complete) continue
    const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher!)),
      views = structuredViews(content.body, content.structure)
    const sourceKey = await hash(item.content_cipher!),
      contextKey = await hostCoverageKey(views, history.replies)
    const cache = history.content.hostMatches?.find(
      x => x.inboxId === item.id && x.sourceKey === sourceKey && x.contextKey === contextKey,
    )
    if (cache?.assessment || (cache?.attempts ?? 0) >= 3) continue
    const binding = { inboxId: item.id, sourceKey, contextKey }
    const entry = { ...binding, attempts: (cache?.attempts ?? 0) + 1 }
    const oldCipher = history.latest.content_cipher!
    const base = {
      ...history.content,
      hostMatches: [
        ...(history.content.hostMatches ?? []).filter(x => x.inboxId !== item.id && allowed.has(x.inboxId)),
        entry,
      ],
      relatedHostReplies: history.content.relatedHostReplies?.filter(
        x => x.inboxId !== item.id && allowed.has(x.inboxId),
      ),
    }
    const started = await seal(env, aad(history.latest), base)
    const claim = await db(env)
      .prepare('UPDATE airbnb_message_links SET content_cipher=? WHERE tenant_id=? AND id=? AND content_cipher=?')
      .bind(started, c.tenant_id, history.latest.id, oldCipher)
      .run()
    if (claim.meta.changes !== 1) continue
    const names = [...privateNames(content), ...privateNames(history.content)]
    const guarded: typeof fetch = async (input, init) =>
      fetchFn(input, typeof init?.body === 'string' ? { ...init, body: minimizeModelRequest(init.body, names) } : init)
    let result: NonNullable<Content['hostMatches']>[number]
    let latestReplyRelated: boolean | undefined
    try {
      const timely = history.latest.sent_at !== null && sentWithinReplyHour(guest.received_at, history.latest.sent_at)
      const mayBeSettledConcern =
        timely &&
        item.reason === 'semantic_faq_unclear' &&
        !directGuestQuestion(content, views) &&
        !(await guestQuestionBasis(item, content, undefined, views))
      const matched = await assessHostCoverage(
        env,
        views,
        history.replies,
        guarded,
        { privateNames: names },
        mayBeSettledConcern ? 'include_settled_concern' : timely,
      )
      result = { ...entry, assessment: matched.assessment }
      latestReplyRelated = matched.latestReplyRelated
    } catch (error) {
      result = { ...entry, failureKind: failureKind(error) }
    }
    const finished = await seal(env, aad(history.latest), {
      ...base,
      hostMatches: [...base.hostMatches.filter(x => x.inboxId !== item.id), result],
      ...(latestReplyRelated === undefined
        ? {}
        : { relatedHostReplies: [...(base.relatedHostReplies ?? []), { ...binding, related: latestReplyRelated }] }),
    })
    const saved = await db(env)
      .prepare(
        'UPDATE airbnb_message_links SET content_cipher=? WHERE tenant_id=? AND id=? AND content_cipher=? AND EXISTS(SELECT 1 FROM inbox WHERE tenant_id=? AND id=? AND content_cipher=?)',
      )
      .bind(finished, c.tenant_id, history.latest.id, started, c.tenant_id, item.id, item.content_cipher!)
      .run()
    if (saved.meta.changes === 1 && result.failureKind)
      await audit(env, {
        tenantId: c.tenant_id,
        connectionId: c.id,
        inboxId: item.id,
        propertyId: item.property_id,
        event: 'host_coverage_failed',
        actorId: 'system',
        result: 'retained',
        decision: { failureKind: result.failureKind },
      }).catch(() => console.warn(JSON.stringify({ event: 'managed_host_coverage_audit_failed' })))
  }
}
