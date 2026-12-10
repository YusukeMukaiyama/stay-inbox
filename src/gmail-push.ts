import { z } from 'zod/v4'

const EnvelopeSchema = z.object({
  message: z.object({
    data: z
      .string()
      .min(1)
      .max(16 * 1024),
    messageId: z.string().min(1).max(256),
    publishTime: z.string().optional(),
  }),
  subscription: z.string().min(1).max(1024),
})

const GmailNotificationSchema = z.object({
  emailAddress: z.string().email(),
  // Real push deliveries can encode this as a JSON integer. Never coerce null,
  // booleans, fractions or imprecise numbers; string uint64 IDs retain every digit.
  historyId: z.union([
    z.string().regex(/^\d+$/),
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).transform(String),
  ]),
})

export interface GmailPushNotification {
  pubsubMessageId: string
  subscription: string
  publishTime: string | null
  emailAddress: string
  historyId: string
}

function decodeBase64UrlUtf8(value: string): string {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  return new TextDecoder().decode(Uint8Array.from(atob(padded), char => char.charCodeAt(0)))
}

export function parseGmailPushEnvelope(input: unknown): GmailPushNotification {
  const envelope = EnvelopeSchema.parse(input)
  const notification = GmailNotificationSchema.parse(JSON.parse(decodeBase64UrlUtf8(envelope.message.data)))
  return {
    pubsubMessageId: envelope.message.messageId,
    subscription: envelope.subscription,
    publishTime: envelope.message.publishTime ?? null,
    emailAddress: notification.emailAddress.toLowerCase(),
    historyId: notification.historyId,
  }
}

export function decodeGmailRaw(value: string): string {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  return new TextDecoder().decode(Uint8Array.from(atob(padded), char => char.charCodeAt(0)))
}
