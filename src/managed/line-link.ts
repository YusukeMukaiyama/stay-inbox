import { z } from 'zod'
import { readTextLimited } from '../http'
import { admitIngress } from './ingress'
import { hash, seal } from './crypto'
import { db } from './db'
import { betaEnabled } from './beta-mailbox'
import { HANDLED_POSTBACK } from './line-presentation'
import { fail, type ManagedEnv } from './types'
import { tenantLineAccount, recipientCandidateAad, type RecipientRow } from './notification-settings'

const Event = z.object({
  type: z.string(),
  timestamp: z.number().int(),
  replyToken: z.string().max(200).optional(),
  source: z.object({ type: z.string(), userId: z.string().optional() }),
  message: z.object({ type: z.string(), text: z.string().max(5000).optional() }).optional(),
  postback: z.object({ data: z.string().max(300) }).optional(),
})
// Verify the original bounded body before parsing it. Never log the signature,
// message text, pairing token or recipient. Pairing makes no outgoing LINE call.
export async function lineLinkWebhook(request: Request, env: ManagedEnv, tenantId?: string): Promise<Response> {
  // Admission comes before any storage read or decryption for an unauthenticated request.
  await admitIngress(request, env, 'line')
  let destination: string | undefined
  if (tenantId) {
    const account = await tenantLineAccount(env, tenantId)
    if (!account) fail('line_pairing_unavailable', 503)
    destination = account.account_key
    env = { ...env, LINE_CHANNEL_SECRET: account.channelSecret, LINE_CHANNEL_ACCESS_TOKEN: account.accessToken }
  }
  if (!betaEnabled(env) || !env.LINE_CHANNEL_SECRET) fail('line_pairing_unavailable', 503)
  const signature = request.headers.get('x-line-signature') ?? ''
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) fail('line_signature_rejected', 401)
  const raw = await readTextLimited(request, 64000),
    bytes = Uint8Array.from(atob(signature), v => v.charCodeAt(0))
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.LINE_CHANNEL_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  if (!(await crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(raw))))
    fail('line_signature_rejected', 401)
  const body = z
      .object({ destination: z.string().optional(), events: z.array(z.unknown()).max(100) })
      .parse(JSON.parse(raw)),
    now = Date.now()
  if (destination && body.destination !== destination) fail('line_signature_rejected', 401)
  for (const value of body.events) {
    const parsed = Event.safeParse(value)
    if (!parsed.success) continue
    const event = parsed.data
    if (
      event.source.type !== 'user' ||
      !/^U[a-f0-9]{32}$/.test(event.source.userId ?? '') ||
      now - event.timestamp > 600000 ||
      event.timestamp > now + 60000
    )
      continue
    if (event.type === 'postback') {
      await handledFromLine(env, event.source.userId!, event.postback?.data ?? '', event.replyToken, tenantId)
      continue
    }
    if (!tenantId || event.type !== 'message' || event.message?.type !== 'text') continue
    const code = event.message.text?.match(/^連携 ([A-Za-z0-9_-]{43})$/)?.[1]
    if (!code) continue
    const codeHash = await hash(code)
    const recipient = await db(env)
      .prepare(
        `SELECT r.* FROM notification_recipients r JOIN tenants t ON t.id=r.tenant_id
      WHERE r.tenant_id=? AND r.pair_code_hash=? AND r.pair_expires_at>? AND r.candidate_cipher IS NULL
      AND r.deleted_at IS NULL AND t.status='active'`,
      )
      .bind(tenantId, codeHash, now)
      .first<RecipientRow>()
    if (recipient)
      await db(env)
        .prepare(
          `UPDATE notification_recipients SET candidate_cipher=? WHERE tenant_id=? AND id=?
      AND pair_code_hash=? AND pair_expires_at>? AND candidate_cipher IS NULL AND deleted_at IS NULL`,
        )
        .bind(
          await seal(env, recipientCandidateAad(tenantId, recipient.id, codeHash), event.source.userId!),
          tenantId,
          recipient.id,
          codeHash,
          now,
        )
        .run()
  }
  return new Response(null, { status: 200 })
}
// "対応済みにする" on a card: only the LINE user an owner linked to this inquiry's mailbox
// may close it. The answer is a free reply message; nothing else is sent.
async function handledFromLine(env: ManagedEnv, userId: string, data: string, replyToken?: string, tenantId?: string) {
  const inboxId = data.match(HANDLED_POSTBACK)?.[1]
  if (!inboxId) return
  const recipientHash = await hash(userId)
  const item = tenantId
    ? await db(env)
        .prepare(
          `SELECT i.tenant_id,i.connection_id,i.status FROM inbox i JOIN tenants t ON t.id=i.tenant_id
    WHERE i.id=? AND i.tenant_id=? AND t.status='active' AND EXISTS(SELECT 1 FROM notification_recipients r
    WHERE r.tenant_id=i.tenant_id AND r.line_hash=? AND r.line_enabled=1 AND r.deleted_at IS NULL)`,
        )
        .bind(inboxId, tenantId, recipientHash)
        .first<{ tenant_id: string; connection_id: string; status: string }>()
    : await db(env)
        .prepare(
          `SELECT i.tenant_id,i.connection_id,i.status FROM inbox i JOIN mailbox_settings s ON s.tenant_id=i.tenant_id AND s.connection_id=i.connection_id
   JOIN tenants t ON t.id=i.tenant_id WHERE i.id=? AND s.line_hash=? AND t.status='active'
   AND NOT EXISTS(SELECT 1 FROM notification_settings n WHERE n.tenant_id=i.tenant_id)`,
        )
        .bind(inboxId, recipientHash)
        .first<{ tenant_id: string; connection_id: string; status: string }>()
  // Unlinked or unrelated users receive no reply, even for a signed provider event.
  if (!item) return
  let text = 'この問い合わせを対応済みにできませんでした。アプリで状態を確認してください。'
  if (item) {
    const wasClosed = item.status === 'closed'
    const result = await env.MAILBOX.getByName(item.connection_id, { locationHint: 'apac-ne' }).markHandledFromLine(
      item.tenant_id,
      inboxId,
      recipientHash,
    )
    if (result.ok)
      text = wasClosed
        ? 'この問い合わせはすでに対応済みです。'
        : '対応済みにしました。未対応の一覧から外し、再通知も止めます。'
  }
  await replyText(env, replyToken, text)
}
async function replyText(env: ManagedEnv, replyToken: string | undefined, text: string) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) return
  try {
    const response = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + env.LINE_CHANNEL_ACCESS_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ replyToken, messages: [{ type: 'text', text }] }),
    })
    // Provider bodies may contain recipient data. Never read or log them.
    await response.body?.cancel()
  } catch {
    /* The inquiry state is already saved; the confirmation message is best effort. */
  }
}
