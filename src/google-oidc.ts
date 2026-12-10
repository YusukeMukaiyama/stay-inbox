import { errorMessage, log } from './log'

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const ALLOWED_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com'])

interface JwtHeader {
  alg?: string
  kid?: string
  typ?: string
}
interface JwtPayload {
  iss?: string
  aud?: string | string[]
  exp?: number
  iat?: number
  email?: string
  email_verified?: boolean
  sub?: string
}

interface GoogleJsonWebKey extends JsonWebKey {
  kid?: string
}
interface GoogleJwks {
  keys?: GoogleJsonWebKey[]
}

function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function decodeJson<T>(value: string): T {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(value))) as T
}

// Keys stay in isolate memory for the provider's max-age (at most six hours), so an
// unauthenticated push does not reach Google on every request. caches.default is not
// used: it does nothing on workers.dev. The cache is per transport, so a test double
// never shares keys with another one.
const JWKS_DEFAULT_SECONDS = 3600
const JWKS_MAX_SECONDS = 6 * 3600
// An unknown key ID refreshes the set at most once a minute.
const JWKS_REFRESH_COOLDOWN_MS = 60_000
interface CachedJwks {
  jwks?: GoogleJwks
  fetchedAt: number
  expiresAt: number
  pending?: Promise<GoogleJwks>
}
const jwksCache = new WeakMap<typeof fetch, CachedJwks>()

function maxAgeSeconds(response: Response): number {
  const match = response.headers.get('cache-control')?.match(/(?:^|,)\s*max-age=(\d+)/i)
  const seconds = match ? Number(match[1]) : JWKS_DEFAULT_SECONDS
  return Math.min(Math.max(seconds, 60), JWKS_MAX_SECONDS)
}

async function loadGoogleJwks(fetchFn: typeof fetch, entry: CachedJwks): Promise<GoogleJwks> {
  try {
    const response = await fetchFn(new Request(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10_000) }))
    if (!response.ok) throw new Error(`google_jwks_fetch_failed:${response.status}`)
    const jwks = await response.json<GoogleJwks>()
    const now = Date.now()
    Object.assign(entry, { jwks, fetchedAt: now, expiresAt: now + maxAgeSeconds(response) * 1000 })
    return jwks
  } catch (error) {
    log('warn', 'google_jwks_fetch_failed', { error: errorMessage(error) })
    throw error
  }
}
// Concurrent requests share one fetch.
function fetchGoogleJwks(fetchFn: typeof fetch, entry: CachedJwks): Promise<GoogleJwks> {
  if (!entry.pending) {
    const pending = loadGoogleJwks(fetchFn, entry)
    const settle = () => {
      if (entry.pending === pending) entry.pending = undefined
    }
    pending.then(settle, settle)
    entry.pending = pending
  }
  return entry.pending
}

async function googleKey(fetchFn: typeof fetch, kid: string): Promise<GoogleJsonWebKey | undefined> {
  let entry = jwksCache.get(fetchFn)
  if (!entry) jwksCache.set(fetchFn, (entry = { fetchedAt: 0, expiresAt: 0 }))
  const now = Date.now()
  const jwks = entry.jwks && entry.expiresAt > now ? entry.jwks : await fetchGoogleJwks(fetchFn, entry)
  const key = jwks.keys?.find(candidate => candidate.kid === kid)
  if (key || now - entry.fetchedAt < JWKS_REFRESH_COOLDOWN_MS) return key
  // Google rotated its keys before our copy expired.
  return (await fetchGoogleJwks(fetchFn, entry)).keys?.find(candidate => candidate.kid === kid)
}

export interface PubSubIdentityConfig {
  audience: string
  serviceAccount: string
  nowSeconds?: number
}

/** Google署名、issuer、audience、service account、時刻をすべて検証する。 */
export async function verifyPubSubJwt(
  token: string,
  config: PubSubIdentityConfig,
  fetchFn: typeof fetch = fetch,
): Promise<JwtPayload> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('jwt_malformed')

  const header = decodeJson<JwtHeader>(parts[0])
  const payload = decodeJson<JwtPayload>(parts[1])
  if (header.alg !== 'RS256' || !header.kid || header.kid.length > 200) throw new Error('jwt_algorithm_rejected')
  // The claims are checked before any key lookup, so a token that could never pass costs no
  // request to Google. They are trusted only together with the signature checked below.
  const now = config.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!payload.iss || !ALLOWED_ISSUERS.has(payload.iss)) throw new Error('jwt_issuer_invalid')
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audiences.includes(config.audience)) throw new Error('jwt_audience_invalid')
  if (!payload.exp || payload.exp <= now - 30) throw new Error('jwt_expired')
  if (!payload.iat || payload.iat > now + 300) throw new Error('jwt_issued_in_future')
  if (payload.email_verified !== true) throw new Error('jwt_email_unverified')
  if (payload.email?.toLowerCase() !== config.serviceAccount.toLowerCase()) {
    throw new Error('jwt_service_account_invalid')
  }

  const jwk = await googleKey(fetchFn, header.kid)
  if (!jwk) throw new Error('jwt_key_not_found')
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
    'verify',
  ])
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    decodeBase64Url(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  )
  if (!valid) throw new Error('jwt_signature_invalid')
  return payload
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization')
  const match = header?.match(/^Bearer\s+(.+)$/i)
  return match?.[1] ?? null
}
