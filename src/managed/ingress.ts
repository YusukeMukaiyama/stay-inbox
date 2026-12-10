import { hash } from './crypto'
import { fail, type ManagedEnv } from './types'

// Cloudflare supplies CF-Connecting-IP. Missing IPs share a bucket and never
// bypass admission. Raw IP addresses are neither persisted nor logged.
export async function admitIngress(request: Request, env: ManagedEnv, kind: 'oauth' | 'push'): Promise<void> {
  const limiter = kind === 'oauth' ? env.AUTH_INGRESS : env.PUSH_INGRESS
  if (!limiter || !env.INGRESS_GLOBAL) fail('ingress_not_configured', 503)
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  if (ip.length > 64) fail('ingress_rate_limited', 429)
  const local = await limiter.limit({ key: `${kind}:${await hash(ip)}` })
  if (!local.success) fail('ingress_rate_limited', 429)
  const global = await env.INGRESS_GLOBAL.limit({ key: kind })
  if (!global.success) fail('ingress_rate_limited', 429)
}
