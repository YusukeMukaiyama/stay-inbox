import { z } from 'zod'
import PostalMime from 'postal-mime'
import { BodyTooLargeError, readJsonLimited, withTimeout } from '../http'
import { decodeGmailRaw } from '../gmail-push'
import { parseAirbnbEmail, isAirbnbNotification } from '../parser'
import { base64url } from './crypto'
import { fail, ManagedError, type Content } from './types'
import { emailNotificationStructure, NOTIFICATION_BODY_MAX_CHARS } from './notification-structure'
import { providerListingId, providerThreadUrl } from './listing'

const Headers = z.array(z.object({ name: z.string(), value: z.string() }))
export const GmailMessage = z.object({
  id: z.string(),
  threadId: z.string(),
  historyId: z.string().optional(),
  internalDate: z.string().regex(/^\d+$/),
  labelIds: z.array(z.string()).default([]),
  sizeEstimate: z.number().optional(),
  raw: z.string().optional(),
  payload: z.object({ headers: Headers.optional() }).optional(),
})
export type GmailMessage = z.infer<typeof GmailMessage>
export function headerValues(message: GmailMessage, name: string): string[] {
  return (message.payload?.headers ?? []).filter(h => h.name.toLowerCase() === name.toLowerCase()).map(h => h.value)
}
export function singleHeader(message: GmailMessage, name: string): string {
  const values = headerValues(message, name)
  if (values.length !== 1) fail('ambiguous_mail_header', 409)
  return values[0]
}
export function authenticatedAirbnb(message: GmailMessage): boolean {
  const from = headerValues(message, 'from')
  if (from.length !== 1 || !isAirbnbNotification(from[0])) return false
  const ar = headerValues(message, 'authentication-results')[0] ?? ''
  if (!/^mx\.google\.com\s*;/i.test(ar)) return false
  const dmarc = /\bdmarc=pass\b[^;]*\bheader\.from=(?:[a-z0-9-]+\.)*airbnb\.com(?:\s|;|$)/i.test(ar)
  const dkim = /\bdkim=pass\b[^;]*\bheader\.(?:d|i)=(?:@|[a-z0-9._-]+@)?(?:[a-z0-9-]+\.)*airbnb\.com(?:\s|;|$)/i.test(
    ar,
  )
  return dmarc || dkim
}
export function relayAddress(value: string): string {
  // Strictly one provider relay address; no RFC groups, multiple addresses, display-name injection, Cc, or Bcc.
  if (/[\r\n,;]/.test(value) || value.length > 300) fail('reply_target_rejected', 409)
  const match = value.trim().match(/^(?:[^<>]*<([^<>]+)>|([^<>]+))$/)
  const address = match?.[1] ?? match?.[2]
  if (!address || !z.email().safeParse(address).success || !/@(?:reply\.)?airbnb\.com$/i.test(address))
    fail('reply_target_rejected', 409)
  return address.toLowerCase()
}
function safeMessageId(value: string): string {
  if (!/^<[a-zA-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-zA-Z0-9.-]+>$/.test(value) || value.length > 500)
    fail('message_id_rejected', 409)
  return value
}
export function buildReply(input: {
  from: string
  replyTo: string
  threadId: string
  subject: string
  rfcMessageId: string
  references: string
  body: string
  sendId: string
}) {
  if (
    !z.email().safeParse(input.from).success ||
    /[\r\n]/.test(input.from) ||
    /[\r\n]/.test(input.subject) ||
    input.subject.length > 1000 ||
    input.body.length > 4000 ||
    !input.body.trim()
  )
    fail('reply_input_rejected', 409)
  const to = relayAddress(input.replyTo),
    parent = safeMessageId(input.rfcMessageId)
  const refs = input.references.trim() ? input.references.trim().split(/\s+/).map(safeMessageId) : []
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(input.sendId)) fail('send_id_rejected', 409)
  const mimeBase64 = (value: string) => {
    const s = base64url(new TextEncoder().encode(value)).replace(/-/g, '+').replace(/_/g, '/')
    return s + '='.repeat((4 - (s.length % 4)) % 4)
  }
  // RFC 2047: each encoded word <=75 chars, without splitting a UTF-8 character.
  const subjectParts: string[] = []
  let part = ''
  for (const character of input.subject) {
    if (new TextEncoder().encode(part + character).length > 42) {
      subjectParts.push(`=?UTF-8?B?${mimeBase64(part)}?=`)
      part = ''
    }
    part += character
  }
  if (part) subjectParts.push(`=?UTF-8?B?${mimeBase64(part)}?=`)
  // Keep the original Subject, thread ID and parent references. No new-message send primitive is exposed.
  const raw = [
    `From: ${input.from}`,
    `To: ${to}`,
    `Subject: ${subjectParts.join('\r\n ')}`,
    `Message-ID: <${input.sendId}@managed.invalid>`,
    `In-Reply-To: ${parent}`,
    `References: ${[...refs.slice(-12), parent].join('\r\n ')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    (mimeBase64(input.body).match(/.{1,76}/g) ?? []).join('\r\n'),
    '',
  ].join('\r\n')
  return { threadId: input.threadId, raw: base64url(new TextEncoder().encode(raw)) }
}
const GmailErrorDetails = z.object({
  error: z.object({
    message: z.string().optional(),
    errors: z.array(z.object({ location: z.string().optional(), reason: z.string().optional() })).optional(),
  }),
})
async function invalidGmailPageToken(response: Response): Promise<boolean> {
  const result = GmailErrorDetails.safeParse(await readJsonLimited(response, 8192).catch(() => undefined))
  if (!result.success) return false
  const { message, errors } = result.data.error
  return (
    !!errors?.some(e => /^page_?token$/i.test(e.location ?? '') || e.reason === 'invalidPageToken') ||
    /\b(?:invalid|expired) page[ _]?token\b|\bpage[ _]?token (?:is |has )?(?:invalid|expired)\b/i.test(message ?? '')
  )
}
function gmailReadFailure(error: unknown): never {
  if (error instanceof BodyTooLargeError) throw error
  const name = error instanceof Error ? error.name : ''
  throw new ManagedError(
    'gmail_api_failed',
    503,
    name === 'TimeoutError' || name === 'AbortError'
      ? 'timeout'
      : name === 'SyntaxError'
        ? 'invalid_json'
        : 'transport',
  )
}
export class GmailClient {
  constructor(
    private readonly accessToken: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly canSend = false,
  ) {}
  private request(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    // The timeout covers the response body as well; its timer stops once the request is done.
    return withTimeout(10000, async signal => {
      // Native workerd fetch rejects a GmailClient receiver; simple JS mocks do not.
      const fetchFn = this.fetchFn
      let response: Response
      try {
        response = await fetchFn(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
          method,
          redirect: 'manual',
          signal,
          headers: { authorization: `Bearer ${this.accessToken}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      } catch (error) {
        if (method === 'GET') gmailReadFailure(error)
        throw error
      }
      if (!response.ok) {
        if (
          response.status === 400 &&
          /^(history|messages)\?/.test(path) &&
          new URLSearchParams(path.split('?')[1]).has('pageToken') &&
          (await invalidGmailPageToken(response))
        )
          fail('gmail_page_token_invalid', 503)
        await response.body?.cancel().catch(() => undefined)
        fail(
          response.status === 404
            ? 'gmail_not_found'
            : response.status === 401
              ? 'gmail_unauthorized'
              : 'gmail_api_failed',
          response.status === 404 ? 404 : 503,
        )
      }
      if (response.status === 204 || path === 'stop') return null
      try {
        return await readJsonLimited(response, 3 * 1024 * 1024)
      } catch (error) {
        if (method === 'GET') gmailReadFailure(error)
        throw error
      }
    })
  }
  async watch(topic: string, labelId = 'INBOX') {
    return z
      .object({ historyId: z.string().regex(/^\d+$/), expiration: z.string().regex(/^\d+$/) })
      .parse(
        await this.request('watch', 'POST', { topicName: topic, labelIds: [labelId], labelFilterBehavior: 'INCLUDE' }),
      )
  }
  async stop(): Promise<void> {
    await this.request('stop', 'POST', {})
  }
  async history(cursor: string, pageToken?: string, labelId = 'INBOX') {
    const q = new URLSearchParams({ startHistoryId: cursor, historyTypes: 'messageAdded', labelId, maxResults: '20' })
    if (pageToken) q.set('pageToken', pageToken)
    let result: unknown
    try {
      result = await this.request(`history?${q}`)
    } catch (e) {
      if (e instanceof ManagedError && e.code === 'gmail_not_found') fail('history_expired', 404)
      throw e
    }
    return z
      .object({
        historyId: z.string().regex(/^\d+$/),
        nextPageToken: z.string().optional(),
        history: z
          .array(
            z.object({
              messagesAdded: z
                .array(z.object({ message: z.object({ id: z.string(), threadId: z.string() }) }))
                .optional(),
            }),
          )
          .default([]),
      })
      .parse(result)
  }
  async recent(pageToken?: string, window?: { after: number; before: number; labelId?: string }) {
    const q = new URLSearchParams({
      q: window ? `after:${window.after} before:${window.before} from:(airbnb.com)` : 'newer_than:7d from:(airbnb.com)',
      labelIds: window?.labelId ?? 'INBOX',
      maxResults: '20',
    })
    if (pageToken) q.set('pageToken', pageToken)
    return z
      .object({
        messages: z.array(z.object({ id: z.string(), threadId: z.string() })).default([]),
        nextPageToken: z.string().optional(),
      })
      .parse(await this.request(`messages?${q}`))
  }
  async message(id: string, format: 'metadata' | 'raw' = 'metadata'): Promise<GmailMessage> {
    return GmailMessage.parse(await this.request(`messages/${encodeURIComponent(id)}?format=${format}`))
  }
  async thread(id: string) {
    return z
      .object({ id: z.string(), messages: z.array(GmailMessage).max(500) })
      .parse(await this.request(`threads/${encodeURIComponent(id)}?format=metadata`))
  }
  async send(reply: ReturnType<typeof buildReply>) {
    if (!this.canSend) fail('gmail_readonly', 409)
    // Never retry this request, even on 401/429/timeout. The caller persisted an irreversible send claim.
    return z.object({ id: z.string(), threadId: z.string() }).parse(await this.request('messages/send', 'POST', reply))
  }
}
export async function parseNotification(
  gmail: GmailClient,
  metadata: GmailMessage,
): Promise<{
  content: Content
  listingId: string | null
  messageCount: number
  warnings: string[]
  retrievalText: string
}> {
  const authenticated = authenticatedAirbnb(metadata)
  if (!authenticated) fail('unauthenticated_notification', 409)
  if ((metadata.sizeEstimate ?? Infinity) > 2 * 1024 * 1024 || metadata.labelIds.includes('SENT'))
    fail('notification_not_eligible', 409)
  const raw = await gmail.message(metadata.id, 'raw')
  if (!raw.raw || raw.raw.length > 2800000 || raw.threadId !== metadata.threadId || raw.id !== metadata.id)
    fail('raw_mail_invalid', 409)
  const mail = await PostalMime.parse(decodeGmailRaw(raw.raw))
  const parsed = parseAirbnbEmail(
    {
      html: mail.html,
      text: mail.text,
      headers: {
        'message-id': singleHeader(metadata, 'message-id'),
        from: singleHeader(metadata, 'from'),
        subject: singleHeader(metadata, 'subject'),
      },
    },
    { strict: true },
  )
  const guest = parsed.messages.filter(m => /^(guest|booker|primary guest|ゲスト|予約者)$/i.test(m.senderRole))
  let replyTo = ''
  try {
    replyTo = relayAddress(singleHeader(metadata, 'reply-to'))
  } catch {
    /* Reviewable, but never sendable. */
  }
  // Never judge only the lossy excerpt. Unknown/guest-supplied layout markers
  // cannot hide a second request. Oversized complete context is review-only.
  if (parsed.contextText === undefined) fail('notification_context_missing', 409)
  // The structure is computed on exactly the stored lines, so a later re-judgment reads the same ranges.
  const body = parsed.contextText.slice(0, NOTIFICATION_BODY_MAX_CHARS)
  const fullContextAtLimit = parsed.contextText.length === NOTIFICATION_BODY_MAX_CHARS
  const structure = emailNotificationStructure(
    mail.html,
    body,
    parsed.contextText.length > NOTIFICATION_BODY_MAX_CHARS
      ? ['context_truncated', ...parsed.warnings]
      : parsed.warnings,
    fullContextAtLimit,
  )
  const warnings = structure.warnings
  // Only the listing Airbnb links to, never an address typed in the guest text.
  const listingId = providerListingId(mail.html),
    airbnbThreadUrl = providerThreadUrl(mail.html)
  return {
    listingId,
    messageCount: guest.length,
    warnings,
    retrievalText: guest.map(m => m.body).join('\n'),
    content: {
      body,
      ...(fullContextAtLimit ? { fullContextAtLimit: true } : {}),
      draft: '',
      subject: singleHeader(metadata, 'subject').slice(0, 1000),
      replyTo,
      rfcMessageId: singleHeader(metadata, 'message-id'),
      references: headerValues(metadata, 'references').join(' ').slice(0, 3000),
      internalDate: Number(metadata.internalDate),
      authenticated,
      draftSource: 'none',
      structure,
      ...(listingId ? { listingId } : {}),
      ...(airbnbThreadUrl ? { airbnbThreadUrl } : {}),
    },
  }
}
