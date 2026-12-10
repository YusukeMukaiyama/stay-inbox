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

async function loadGoogleJwks(fetchFn: typeof fetch): Promise<GoogleJwks> {
  const request = new Request(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10_000) })
  const cache = typeof caches === 'undefined' ? null : caches.default
  const cached = cache ? await cache.match(request) : undefined
  if (cached) return cached.json<GoogleJwks>()

  const response = await fetchFn(request)
  if (!response.ok) throw new Error(`google_jwks_fetch_failed:${response.status}`)
  if (cache) {
    const toCache = new Response(response.clone().body, response)
    toCache.headers.set('cache-control', response.headers.get('cache-control') ?? 'public, max-age=3600')
    await cache.put(request, toCache).catch(error => {
      log('warn', 'google_jwks_cache_write_failed', { error: errorMessage(error) })
    })
  }
  return response.json<GoogleJwks>()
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
  if (header.alg !== 'RS256' || !header.kid) throw new Error('jwt_algorithm_rejected')

  const jwks = await loadGoogleJwks(fetchFn)
  const jwk = jwks.keys?.find(candidate => candidate.kid === header.kid)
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
  return payload
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization')
  const match = header?.match(/^Bearer\s+(.+)$/i)
  return match?.[1] ?? null
}
