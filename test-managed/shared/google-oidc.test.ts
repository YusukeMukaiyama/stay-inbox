import { describe, expect, it } from 'vitest'
import { bearerToken, verifyPubSubJwt } from '../../src/google-oidc'

function b64url(input: string | ArrayBuffer): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

async function fixture(overrides: Record<string, unknown> = {}) {
  const keys = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair
  const now = Math.floor(Date.now() / 1000)
  const header = b64url(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' }))
  const payload = b64url(
    JSON.stringify({
      iss: 'https://accounts.google.com',
      aud: 'https://worker.example/webhooks/gmail',
      exp: now + 600,
      iat: now - 5,
      email: 'push@example.iam.gserviceaccount.com',
      email_verified: true,
      ...overrides,
    }),
  )
  const signingInput = `${header}.${payload}`
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    keys.privateKey,
    new TextEncoder().encode(signingInput),
  )
  const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as JsonWebKey & { kid?: string }
  jwk.kid = 'test-key'
  return {
    token: `${signingInput}.${b64url(signature)}`,
    fetch: (async () => Response.json({ keys: [jwk] })) as typeof fetch,
    now,
  }
}

describe('Pub/Sub OIDC', () => {
  it('Google署名・audience・service accountが全部一致すると通す', async () => {
    const f = await fixture()
    await expect(
      verifyPubSubJwt(
        f.token,
        {
          audience: 'https://worker.example/webhooks/gmail',
          serviceAccount: 'push@example.iam.gserviceaccount.com',
          nowSeconds: f.now,
        },
        f.fetch,
      ),
    ).resolves.toMatchObject({ email_verified: true })
  })

  it('audienceが違えば署名が正しくても拒否する', async () => {
    const f = await fixture()
    await expect(
      verifyPubSubJwt(
        f.token,
        {
          audience: 'https://other.example/webhooks/gmail',
          serviceAccount: 'push@example.iam.gserviceaccount.com',
          nowSeconds: f.now,
        },
        f.fetch,
      ),
    ).rejects.toThrow('jwt_audience_invalid')
  })

  it('期限切れを拒否する', async () => {
    const now = Math.floor(Date.now() / 1000)
    const f = await fixture({ exp: now - 60 })
    await expect(
      verifyPubSubJwt(
        f.token,
        {
          audience: 'https://worker.example/webhooks/gmail',
          serviceAccount: 'push@example.iam.gserviceaccount.com',
          nowSeconds: now,
        },
        f.fetch,
      ),
    ).rejects.toThrow('jwt_expired')
  })

  it('Bearerヘッダーだけを受ける', () => {
    expect(bearerToken(new Request('https://x', { headers: { authorization: 'Bearer abc.def' } }))).toBe('abc.def')
    expect(bearerToken(new Request('https://x'))).toBeNull()
  })
})
