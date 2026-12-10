import { z } from 'zod'
import type { ManagedEnv } from './types'
import { fail } from './types'

export function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function unbase64(value: string): Uint8Array<ArrayBuffer> {
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, c => c.charCodeAt(0))
}
export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}
export async function hash(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))))
}
const Envelope = z.object({ kid: z.string().min(1).max(40), iv: z.string(), data: z.string() }).strict()
export class StoredCipherFormatError extends Error {
  constructor() {
    super('stored_cipher_format_invalid')
  }
}
export class KeyringUnavailableError extends Error {
  constructor() {
    super('keyring_unavailable')
  }
}
export class StoredRecordFormatError extends Error {
  constructor() {
    super('stored_record_format_invalid')
  }
}
async function key(env: ManagedEnv, kid: string) {
  if (!env.TOKEN_KEYRING) fail('keyring_not_configured', 503)
  let keys: Record<string, string>
  try {
    keys = z.record(z.string(), z.string()).parse(JSON.parse(env.TOKEN_KEYRING))
  } catch {
    throw new KeyringUnavailableError()
  }
  if (!Object.hasOwn(keys, kid)) fail('key_unavailable', 503)
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = unbase64(keys[kid])
  } catch {
    throw new KeyringUnavailableError()
  }
  if (bytes.length !== 32) fail('invalid_key', 503)
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
export async function seal(env: ManagedEnv, aad: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
    await key(env, env.ACTIVE_KEY_ID),
    new TextEncoder().encode(JSON.stringify(value)),
  )
  return JSON.stringify({ kid: env.ACTIVE_KEY_ID, iv: base64url(iv), data: base64url(new Uint8Array(data)) })
}
export async function open(env: ManagedEnv, aad: string, cipher: string): Promise<unknown> {
  let e: z.infer<typeof Envelope>
  try {
    e = Envelope.parse(JSON.parse(cipher))
  } catch {
    throw new StoredCipherFormatError()
  }
  let iv: Uint8Array<ArrayBuffer>, dataBytes: Uint8Array<ArrayBuffer>
  try {
    iv = unbase64(e.iv)
    dataBytes = unbase64(e.data)
  } catch {
    throw new StoredCipherFormatError()
  }
  if (iv.length !== 12) fail('invalid_cipher', 503)
  const data = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
    await key(env, e.kid),
    dataBytes,
  )
  try {
    return JSON.parse(new TextDecoder().decode(data)) as unknown
  } catch {
    throw new StoredCipherFormatError()
  }
}
export async function openParsed<T>(env: ManagedEnv, aad: string, cipher: string, schema: z.ZodType<T>): Promise<T> {
  const value = await open(env, aad, cipher)
  try {
    return schema.parse(value)
  } catch (error) {
    if (error instanceof z.ZodError) throw new StoredRecordFormatError()
    throw error
  }
}
export function connectionAad(c: { tenant_id: string; id: string }): string {
  return `token:${c.tenant_id}:${c.id}`
}
export function inboxAad(i: { tenant_id: string; connection_id: string; id: string }): string {
  return `inbox:${i.tenant_id}:${i.connection_id}:${i.id}`
}
