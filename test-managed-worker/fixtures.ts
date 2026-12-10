import { env } from 'cloudflare:workers'
import type { D1Migration } from 'cloudflare:test'
import { applyD1Migrations, runInDurableObject } from 'cloudflare:test'
import { vi } from 'vitest'
import { hash, seal, inboxAad, connectionAad, base64url } from '../src/managed/crypto'
import { connection } from '../src/managed/db'
import worker from '../src/managed/index'
import type { Auth, Content, Faq, Inbox, ManagedEnv } from '../src/managed/types'
import type { GmailMessage } from '../src/managed/gmail'
import { RISK_QUESTIONS, EXTRA_QUESTIONS, type Assessment } from '../src/managed/safety'
import { runtimeScope } from '../src/managed/beta-mailbox'
import { liveScopeKey, type LiveScope } from '../src/managed/live-review'
import { jevRetry } from '../src/managed/jev'
import { flushTenantNotifications } from '../src/managed/notification-delivery'
import { accountAad, recipientAad, recipientLineAad } from '../src/managed/notification-settings'
// Retries of a failing model call do not wait in tests.
jevRetry.delaysMs = [0, 0]

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[]
    }
  }
}
// Most boundary tests are isolated from counters; dedicated ingress tests use real bindings.
const permitted = { limit: async () => ({ success: true }) }
export const cfg: ManagedEnv = new Proxy(env, {
  get: (target, key) =>
    ['AUTH_INGRESS', 'PUSH_INGRESS', 'INGRESS_GLOBAL'].includes(String(key))
      ? permitted
      : Reflect.get(target, key, target),
})
export const ids = {
  tenant: '11111111-1111-4111-8111-111111111111',
  other: '22222222-2222-4222-8222-222222222222',
  user: '33333333-3333-4333-8333-333333333333',
  viewer: '44444444-4444-4444-8444-444444444444',
  connection: '55555555-5555-4555-8555-555555555555',
  property: '66666666-6666-4666-8666-666666666666',
  foreignProperty: '77777777-7777-4777-8777-777777777777',
  item: '88888888-8888-4888-8888-888888888888',
}
export const faq: Faq = {
  id: 'wifi',
  language: 'en',
  category: 'wifi',
  patterns: ['Wi-Fi password', 'wifi network'],
  template: 'Wi-Fi: {{wifi_ssid}} / {{wifi_password}}',
  autoSendOk: true,
}
export function assessment(): Assessment {
  const choice = (name: string) => ({
    type: 'choice' as const,
    choice: name,
    probabilities: { [name]: 1 },
    confidence: 1,
  })
  return {
    questionVersion: 'managed-jev-v3',
    riskAssessed: true,
    model: 'jev-1.13.0',
    faqId: 'wifi',
    language: 'en',
    choices: { category: choice('wifi'), faq: choice('wifi'), language: choice('en') },
    nouls: Object.fromEntries(
      [...Object.keys(RISK_QUESTIONS), ...EXTRA_QUESTIONS].map(k => [k, 0]),
    ) as Assessment['nouls'],
    complete: 1,
    evaluationId: 'eval-v3-test-fixture',
  }
}
export async function seed(mode = 'manual') {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  await env.DB.batch([
    env.DB.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').bind(ids.tenant, 'Primary', Date.now()),
    env.DB.prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').bind(ids.other, 'Other', Date.now()),
    env.DB.prepare('INSERT INTO users(id,google_sub,email_cipher,created_at) VALUES(?,?,?,?)').bind(
      ids.user,
      'user-sub',
      await seal(cfg, `user:${ids.user}`, 'owner@example.test'),
      Date.now(),
    ),
    env.DB.prepare('INSERT INTO users(id,google_sub,email_cipher,created_at) VALUES(?,?,?,?)').bind(
      ids.viewer,
      'viewer-sub',
      await seal(cfg, `user:${ids.viewer}`, 'viewer@example.test'),
      Date.now(),
    ),
    env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')").bind(ids.tenant, ids.user),
    env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'viewer')").bind(ids.tenant, ids.viewer),
    env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')").bind(ids.other, ids.viewer),
  ])
  const token = 'session-owner-00000000000000000000000000000',
    tokenHash = await hash(token),
    viewerHash = await hash('session-viewer-0000000000000000000000000000')
  await env.DB.batch([
    env.DB.prepare('INSERT INTO sessions(token_hash,user_id,tenant_id,csrf,expires_at) VALUES(?,?,?,?,?)').bind(
      tokenHash,
      ids.user,
      ids.tenant,
      'csrf-owner',
      Date.now() + 86400000,
    ),
    env.DB.prepare('INSERT INTO sessions(token_hash,user_id,tenant_id,csrf,expires_at) VALUES(?,?,?,?,?)').bind(
      viewerHash,
      ids.viewer,
      ids.tenant,
      'csrf-viewer',
      Date.now() + 86400000,
    ),
    env.DB.prepare(
      "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,token_cipher,status,watch_expires_at,watch_renewed_at,created_at) VALUES(?,?,?,?,?,?,'active',?,?,?)",
    ).bind(
      ids.connection,
      ids.tenant,
      'mail-sub',
      await hash('host@example.test'),
      await seal(cfg, `email:${ids.tenant}:${ids.connection}`, 'host@example.test'),
      await seal(cfg, connectionAad({ tenant_id: ids.tenant, id: ids.connection }), {
        refresh_token: 'synthetic-refresh',
      }),
      Date.now() + 7 * 86400000,
      Date.now(),
      Date.now(),
    ),
    env.DB.prepare(
      'INSERT INTO properties(id,tenant_id,name,mode,config_revision,facts_revision,faq_revision,facts_confirmed) VALUES(?,?,?, ?,1,1,1,1)',
    ).bind(ids.property, ids.tenant, 'House', mode),
    env.DB.prepare('INSERT INTO properties(id,tenant_id,name) VALUES(?,?,?)').bind(
      ids.foreignProperty,
      ids.other,
      'Foreign House',
    ),
    env.DB.prepare('INSERT INTO config_versions(tenant_id,property_id,revision,created_at) VALUES(?,?,1,?)').bind(
      ids.tenant,
      ids.property,
      Date.now(),
    ),
    env.DB.prepare(
      'INSERT INTO property_versions(tenant_id,property_id,revision,facts_cipher,approved_by,created_at) VALUES(?,?,1,?,?,?)',
    ).bind(
      ids.tenant,
      ids.property,
      await seal(cfg, `facts:${ids.tenant}:${ids.property}:1`, {
        wifi_ssid: 'Guest',
        wifi_password: 'private-password',
      }),
      ids.user,
      Date.now(),
    ),
    env.DB.prepare(
      'INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,?,?,?,?,?,1,?,?)',
    ).bind(
      ids.tenant,
      ids.property,
      faq.id,
      faq.language,
      faq.category,
      JSON.stringify(faq.patterns),
      faq.template,
      ids.user,
      Date.now(),
    ),
    env.DB.prepare(
      'INSERT INTO thread_bindings(tenant_id,connection_id,thread_id,property_id,approved_by,created_at) VALUES(?,?,?,?,?,?)',
    ).bind(ids.tenant, ids.connection, 'gmail-thread', ids.property, ids.user, Date.now()),
  ])
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), async (_obj, state) => {
    await state.storage.put('history', '100')
  })
  const auth: Auth = {
    tenantId: ids.tenant,
    userId: ids.user,
    role: 'owner',
    sessionHash: tokenHash,
    csrf: 'csrf-owner',
  }
  return auth
}
export function metadata(id = 'gmail-message', thread = 'gmail-thread', date = 1000): GmailMessage {
  return {
    id,
    threadId: thread,
    internalDate: String(date),
    labelIds: ['INBOX'],
    sizeEstimate: 2000,
    payload: {
      headers: [
        { name: 'From', value: 'Airbnb <express@airbnb.com>' },
        { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=airbnb.com' },
        { name: 'Reply-To', value: 'relay@reply.airbnb.com' },
        { name: 'Message-ID', value: '<source@airbnb.com>' },
        { name: 'Subject', value: 'Guest question' },
      ],
    },
  }
}
export async function seedInbox(
  status: Inbox['status'] = 'review',
  id = ids.item,
  messageId = 'gmail-message',
  createdAt = Date.now(),
  extra: Partial<Content> = {},
) {
  const content: Content = {
    body: 'What is the Wi-Fi password?',
    draft: 'Wi-Fi: Guest / private-password',
    subject: 'Guest question',
    replyTo: 'relay@reply.airbnb.com',
    rfcMessageId: '<source@airbnb.com>',
    references: '',
    internalDate: 1000,
    authenticated: true,
    draftSource: 'template',
    ...extra,
  }
  await env.DB.prepare(
    'INSERT INTO inbox(id,tenant_id,connection_id,message_id,thread_id,property_id,config_revision,facts_revision,faq_revision,faq_id,status,reason,content_cipher,decision_json,created_at,expires_at) VALUES(?,?,?,?,?,?,1,1,1,?,?,?,?,?,?,?)',
  )
    .bind(
      id,
      ids.tenant,
      ids.connection,
      messageId,
      'gmail-thread',
      ids.property,
      'wifi',
      status,
      'test',
      await seal(cfg, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id }), content),
      JSON.stringify(assessment()),
      createdAt,
      Date.now() + 86400000,
    )
    .run()
  return content
}
export async function req(
  path: string,
  method = 'GET',
  body?: unknown,
  viewer = false,
  csrf = true,
  origin = 'https://app.example.test',
) {
  return worker.fetch(
    new Request('https://app.example.test' + path, {
      method,
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        'content-type': 'application/json',
        origin,
        ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    cfg,
  )
}
// The verified English provider layout (anonymized fixture) around a synthetic guest message.
export function verifiedNotification(body: string, listing = 'Synthetic House') {
  return (
    '<html><body><div>Reservation for ' +
    listing +
    ', Oct 9 – 11</div><p>For your protection and safety, <a href="https://www.airbnb.com/help/article/209">always communicate through Airbnb</a>.</p>' +
    '<h2>GuestName</h2><p>Guest</p><p>' +
    body +
    '</p><div><a href="https://www.airbnb.com/hosting/thread/999"><span>Reply</span></a></div><p>You can also respond by replying directly to this email.</p>' +
    '<div><a href="https://www.airbnb.com/rooms/123"><h2>' +
    listing +
    '</h2></a></div><p>Home - Entire home/apt hosted by Host</p><div>Check-in</div><div>Friday</div><div>October 9, 2026</div><div>4:00 PM</div>' +
    '<div>Checkout</div><div>Sunday</div><div>October 11, 2026</div><div>11:00 AM</div><div>Guests</div><div>2 adults</div>' +
    '<p>Get the app.</p><p>The fastest, easiest way to Airbnb.</p><p>Airbnb Ireland UC , 8 Hanover Quay, Dublin 2, Ireland</p><p>Update your email preferences to choose which emails you get or unsubscribe from this type of email.</p></body></html>'
  )
}
// Synthetic Jev verdict shared by the legacy judgment and semantic FAQ questions.
export interface Classification {
  faq?: string
  category?: string
  language?: string
  risks?: Record<string, number>
  confidence?: number
  selectedProbability?: number
  complete?: number
  // Semantic FAQ path: the requested outcome (request_scope) and whether the
  // guest asked for anything at all; defaults follow risks.needs_human.
  request?: 'information' | 'decision' | 'incident' | 'no_request' | 'uncertain'
  // Semantic FAQ path: every FAQ id that answers part of the message (defaults to [faq]),
  // and message parts the model judges covered with too little confidence to rely on.
  faqs?: string[]
  uncertainParts?: number[]
}
export function mockProviders(
  options: {
    sendFailure?: boolean
    newer?: boolean
    historyExpired?: boolean
    body?: string
    html?: string
    // Real message notifications carry a reply subject; set it to test layouts that must stay on the review path.
    subject?: string
    jevFailure?: boolean
    revoke?: boolean
    historyMessage?: boolean
    classification?: Classification
  } = {},
) {
  const requests: { url: string; method: string; body: string }[] = [],
    sends: string[] = []
  const mock = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url),
      body = new TextDecoder().decode(await request.arrayBuffer())
    requests.push({ url: url.toString(), method: request.method, body })
    if (url.origin === 'https://oauth2.googleapis.com' && url.pathname === '/token')
      return options.revoke
        ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: 'synthetic-access', expires_in: 3600, token_type: 'Bearer' })
    if (url.origin === 'https://gmail.googleapis.com') {
      const path = url.pathname.replace('/gmail/v1/users/me/', '')
      if (path === 'watch') return Response.json({ historyId: '200', expiration: String(Date.now() + 7 * 86400000) })
      if (path === 'history')
        return options.historyExpired
          ? new Response('', { status: 404 })
          : Response.json({
              historyId: '101',
              history: options.historyMessage
                ? [{ messagesAdded: [{ message: { id: 'gmail-message', threadId: 'gmail-thread' } }] }]
                : [],
            })
      if (path === 'messages') return Response.json({ messages: [{ id: 'gmail-message', threadId: 'gmail-thread' }] })
      if (path === 'messages/gmail-message') {
        const m = metadata()
        if (options.subject)
          m.payload!.headers = m.payload!.headers!.map(h =>
            h.name === 'Subject' ? { ...h, value: options.subject! } : h,
          )
        if (url.searchParams.get('format') === 'raw') {
          const html = options.html ?? verifiedNotification(options.body ?? 'What is the Wi-Fi password?')
          return Response.json({
            ...m,
            raw: base64url(
              new TextEncoder().encode(
                'From: express@airbnb.com\r\nSubject: Guest question\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n' +
                  html,
              ),
            ),
          })
        }
        return Response.json(m)
      }
      if (path === 'threads/gmail-thread')
        return Response.json({
          id: 'gmail-thread',
          messages: [metadata(), ...(options.newer ? [metadata('newer', 'gmail-thread', 2000)] : [])],
        })
      if (path === 'messages/send') {
        sends.push(body)
        return options.sendFailure
          ? new Response('', { status: 503 })
          : Response.json({ id: 'sent-1', threadId: 'gmail-thread' })
      }
    }
    if (url.origin === 'https://api.typesafe.ai' && url.pathname === '/v1/systemone') {
      if (options.jevFailure) return new Response('', { status: 529 })
      const request = JSON.parse(body) as {
        questions: Record<string, { type: string; criteria?: Record<string, string> }>
      }
      return Response.json({
        model: 'jev-1.13.0',
        usage: { input_tokens: 100, output_tokens: 10 },
        answers: Object.fromEntries(
          Object.entries(request.questions).map(([id, q]) => {
            const verdict = options.classification,
              risk = (key: string) => (verdict?.risks?.[key] ?? 0) >= 0.5,
              // A flagged risk (refund, reservation change...) means the guest asked for a decision.
              decision = Object.values(verdict?.risks ?? {}).some(v => v >= 0.5)
            if (q.type === 'noul')
              return [
                id,
                { type: 'noul', noul: id === 'complete' ? (verdict?.complete ?? 1) : (verdict?.risks?.[id] ?? 0) },
              ]
            const keys = Object.keys(q.criteria ?? {})
            let probability = verdict?.selectedProbability ?? 1
            // Semantic FAQ questions (the production path for ordinary inquiries) follow the same verdict.
            const complete = (verdict?.complete ?? 1) >= 0.5
            const semantic = id.startsWith('reason_')
              ? verdict?.request === 'decision'
                ? 'host_action'
                : 'faq_missing'
              : id === 'latest_reply' || id.startsWith('match_') || /^coverage_\d+$/.test(id)
                ? 'uncertain'
                : /^request_\d+$/.test(id)
                  ? 'request'
                  : id === 'speech_act'
                    ? verdict?.request === 'no_request'
                      ? 'social_update'
                      : 'attention'
                    : id === 'guest_resolution'
                      ? 'open_or_absent'
                      : id === 'notification_intent'
                        ? verdict?.request === 'no_request'
                          ? 'no_request'
                          : verdict?.request === 'uncertain'
                            ? 'uncertain'
                            : 'attention'
                        : id === 'request_scope'
                          ? (verdict?.request ?? (decision ? 'decision' : 'information'))
                          : id === 'resolved_scope'
                            ? verdict?.request === 'decision' || (!verdict?.request && decision)
                              ? 'decision'
                              : 'information'
                            : id === 'reply_language'
                              ? (verdict?.language ?? 'en')
                              : id.startsWith('source_')
                                ? (verdict?.faqs ?? [verdict?.faq ?? 'wifi']).some(faq =>
                                    JSON.stringify(q).includes('source ' + faq + ' '),
                                  )
                                  ? 'answers'
                                  : 'unrelated'
                                : id === 'complete'
                                  ? complete
                                    ? 'complete'
                                    : 'incomplete'
                                  : id === 'faithful'
                                    ? 'supported'
                                    : id === 'applicability'
                                      ? 'match'
                                      : id.startsWith('part_')
                                        ? complete
                                          ? 'covered'
                                          : 'pending'
                                        : undefined
            // Draft judgment (v4) questions are choices; the same verdict drives both question versions.
            let choice =
              semantic ??
              (id === 'category'
                ? (verdict?.category ?? 'wifi')
                : id === 'language'
                  ? (verdict?.language ?? 'en')
                  : id === 'faq'
                    ? (verdict?.faq ?? 'wifi')
                    : id === 'coverage'
                      ? (verdict?.complete ?? 1) >= 0.5
                        ? 'covered'
                        : 'missing'
                      : id === 'other_request'
                        ? risk('multiple')
                          ? 'present'
                          : 'absent'
                        : id === 'action'
                          ? risk('needs_human')
                            ? 'intervention'
                            : 'information'
                          : id === 'rule_scope'
                            ? risk('policy')
                              ? 'exception'
                              : 'not_about_rules'
                            : keys.includes('present')
                              ? risk(id)
                                ? 'present'
                                : 'absent'
                              : (verdict?.faq ?? 'wifi'))
            if (id.startsWith('part_') && verdict?.uncertainParts?.includes(Number(id.slice(5)))) probability = 0.8
            if (id === 'coverage' || id === 'complete' || id.startsWith('part_')) {
              const complete = verdict?.complete ?? 1
              probability = Math.min(probability, complete >= 0.5 ? complete : 1 - complete)
              if (!keys.includes(choice)) choice = keys[0]
            }
            const confidence =
              verdict?.confidence ?? (keys.length > 1 ? (keys.length * probability - 1) / (keys.length - 1) : 1)
            return [
              id,
              {
                type: 'choice',
                choice,
                confidence,
                probabilities: Object.fromEntries(
                  keys.map(k => [k, k === choice ? probability : (1 - probability) / (keys.length - 1)]),
                ),
              },
            ]
          }),
        ),
      })
    }
    throw new Error('unexpected_external_request')
  })
  vi.stubGlobal('fetch', mock)
  return { requests, sends, mock }
}
export const lineUser = 'U' + 'a'.repeat(32)
export const routedLineRecipientId = '99999999-9999-4999-8999-999999999999'

export async function seedRoutedLine(local: ManagedEnv) {
  const tenant = ids.tenant
  const recipient = routedLineRecipientId
  await env.DB.batch([
    env.DB.prepare('INSERT INTO notification_settings(tenant_id,revision,enabled,created_at) VALUES(?,1,1,?)').bind(
      tenant,
      Date.now(),
    ),
    env.DB.prepare(
      'INSERT INTO tenant_line_accounts(tenant_id,account_key,official_id,credentials_cipher,updated_at) VALUES(?,?,?,?,?)',
    ).bind(
      tenant,
      'U' + 'f'.repeat(32),
      '@synthetic',
      await seal(local, accountAad(tenant), { accessToken: 'synthetic-routed-line', channelSecret: 'a'.repeat(32) }),
      Date.now(),
    ),
    env.DB.prepare(
      `INSERT INTO notification_recipients(id,tenant_id,profile_cipher,email_enabled,line_enabled,line_cipher,line_hash)
      VALUES(?,?,?,0,1,?,?)`,
    ).bind(
      recipient,
      tenant,
      await seal(local, recipientAad(tenant, recipient), { name: 'Synthetic host', email: null }),
      await seal(local, recipientLineAad(tenant, recipient), lineUser),
      await hash(lineUser),
    ),
  ])
}

// The default one-minute batch is exercised independently in notification-routing.test.ts.
// For card-content and persistence assertions, make the stored inquiry eligible before dispatch.
export async function dispatchRoutedLine(local: ManagedEnv) {
  await env.DB.prepare('UPDATE notification_events SET not_before=MIN(not_before,?) WHERE tenant_id=?')
    .bind(Date.now(), ids.tenant)
    .run()
  return flushTenantNotifications(local, ids.tenant)
}

// An owner-started beta intake window for the fixture mailbox, linked to lineUser.
// This is the production configuration: beta intake with semantic FAQ matching.
export async function betaEnv(scope: Record<string, unknown> = {}): Promise<ManagedEnv> {
  const now = Math.floor(Date.now() / 1000)
  const s = {
    after: now - 60,
    before: now + 3600,
    maxMessages: 10,
    maxJevCalls: 20,
    maxNotifications: 10,
    ...scope,
  } as {
    after: number
    before: number
    maxMessages: number
    maxJevCalls: number
    maxNotifications: number
  }
  const local: ManagedEnv = {
    ...cfg,
    ACCESS_MODE: 'private',
    PRIVATE_USER_HASHES: JSON.stringify(await Promise.all(['owner@example.test', 'host@example.test'].map(hash))),
    DELIVERY_MODE: 'draft_only',
    GMAIL_ACCESS_MODE: 'readonly',
    SEND_ENABLED: 'false',
    AUTO_SEND_ENABLED: 'false',
    EXCEPTION_DRAFTS_ENABLED: 'false',
    BETA_ENABLED: 'true',
    SEMANTIC_FAQ_ENABLED: 'true',
    LINE_NOTIFICATIONS_ENABLED: 'true',
    LINE_CHANNEL_ACCESS_TOKEN: 'synthetic-line-token',
  }
  await env.DB.prepare(
    `INSERT INTO mailbox_settings(tenant_id,connection_id,revision,enabled,run_id,started_at,ends_at,max_reads,max_jev,max_line,line_cipher,line_hash,paired_at)
     VALUES(?,?,1,1,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(tenant_id,connection_id) DO UPDATE SET enabled=1,run_id=excluded.run_id,started_at=excluded.started_at,ends_at=excluded.ends_at,
       max_reads=excluded.max_reads,max_jev=excluded.max_jev,max_line=excluded.max_line,line_cipher=excluded.line_cipher,line_hash=excluded.line_hash`,
  )
    .bind(
      ids.tenant,
      ids.connection,
      crypto.randomUUID(),
      s.after,
      s.before,
      s.maxMessages,
      s.maxJevCalls,
      s.maxNotifications,
      await seal(local, `line-recipient:${ids.tenant}:${ids.connection}`, lineUser),
      await hash(lineUser),
      Date.now(),
    )
    .run()
  return local
}
// The fixture mailbox's current intake scope, as the coordinator resolves it.
export async function intakeScope(config: ManagedEnv): Promise<LiveScope> {
  return (await runtimeScope(config, await connection(config, ids.connection)))!
}
// Sets a usage counter of the current intake window directly.
export async function intakeUsage(config: ManagedEnv, metric: 'reads' | 'jev' | 'line', value: number) {
  await env.DB.prepare(
    'INSERT INTO live_review_budgets(scope_hash,metric,value) VALUES(?,?,?) ON CONFLICT(scope_hash,metric) DO UPDATE SET value=excluded.value',
  )
    .bind(await liveScopeKey(await intakeScope(config)), metric, value)
    .run()
}
// Changes the fixture mailbox's intake settings the way an owner or the clock would.
export async function updateIntake(changes: {
  after?: number
  before?: number
  maxMessages?: number
  maxJevCalls?: number
  maxNotifications?: number
  enabled?: boolean
  linked?: boolean
  lineUser?: string
}) {
  const columns: [string, unknown][] = [
    ['started_at', changes.after],
    ['ends_at', changes.before],
    ['max_reads', changes.maxMessages],
    ['max_jev', changes.maxJevCalls],
    ['max_line', changes.maxNotifications],
    ['enabled', changes.enabled === undefined ? undefined : changes.enabled ? 1 : 0],
  ]
  const set = columns.filter(([, v]) => v !== undefined)
  if (changes.linked === false) set.push(['line_cipher', null], ['line_hash', null])
  if (changes.lineUser)
    set.push(
      ['line_cipher', await seal(cfg, `line-recipient:${ids.tenant}:${ids.connection}`, changes.lineUser)],
      ['line_hash', await hash(changes.lineUser)],
    )
  await env.DB.prepare(
    `UPDATE mailbox_settings SET ${set.map(([k]) => k + '=?').join(',')},revision=revision+1 WHERE tenant_id=? AND connection_id=?`,
  )
    .bind(...set.map(([, v]) => v), ids.tenant, ids.connection)
    .run()
}
// Synthetic providers for the live window: labelled new mail and a recorded LINE push API.
export function lineProviders(
  options: {
    body?: string
    lineStatus?: number
    accepted?: boolean
    revoke?: boolean
    gmailFailure?: boolean
    classification?: Classification
  } = {},
) {
  const p = mockProviders({
      historyMessage: true,
      body: options.body,
      revoke: options.revoke,
      classification: options.classification,
    }),
    original = p.mock.getMockImplementation()!,
    line: { key: string; body: string }[] = []
  p.mock.mockImplementation(async (input, init) => {
    const request = new Request(input, init),
      url = new URL(request.url)
    if (url.origin === 'https://api.line.me') {
      if (url.pathname.endsWith('/quota')) return Response.json({ type: 'limited', value: 200 })
      if (url.pathname.endsWith('/quota/consumption')) return Response.json({ totalUsage: 0 })
      line.push({ key: request.headers.get('x-line-retry-key') ?? '', body: await request.text() })
      return new Response('PRIVATE_PROVIDER_ERROR', {
        status: options.lineStatus ?? 200,
        headers: options.accepted ? { 'x-line-accepted-request-id': 'accepted-request' } : {},
      })
    }
    if (options.gmailFailure && url.origin === 'https://gmail.googleapis.com') return new Response('', { status: 503 })
    const response = await original(input, init)
    if (url.pathname.endsWith('/messages/gmail-message')) {
      const m = (await response.json()) as Record<string, unknown>
      m.internalDate = String(Date.now())
      m.labelIds = ['INBOX', 'Label_live']
      return Response.json(m)
    }
    return response
  })
  return { ...p, line }
}
