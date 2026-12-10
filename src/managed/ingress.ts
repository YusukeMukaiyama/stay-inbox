import { hash } from './crypto'
import { fail, type ManagedEnv } from './types'

// Each unauthenticated entry has its own aggregate bucket, so a flood on one webhook
// cannot stop the other webhook or sign-in.
export type IngressKind = 'oauth' | 'gmail' | 'line'

function ipv4(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p))) return null
  const octets = parts.map(Number)
  return octets.every(o => o <= 255) ? octets : null
}
function ipv6Groups(value: string): number[] | null {
  let address = value
  // An embedded IPv4 tail (::ffff:192.0.2.1) is two groups.
  const tail = address.slice(address.lastIndexOf(':') + 1)
  if (tail.includes('.')) {
    const o = ipv4(tail)
    if (!o) return null
    address = address.slice(0, address.length - tail.length) + ((o[0] << 8) | o[1]).toString(16) + ':'
    address += ((o[2] << 8) | o[3]).toString(16)
  }
  const halves = address.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : [],
    rest = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  if (halves.length === 2 ? head.length + rest.length > 7 : head.length !== 8) return null
  const groups =
    halves.length === 2 ? [...head, ...Array<string>(8 - head.length - rest.length).fill('0'), ...rest] : head
  if (!groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.map(g => parseInt(g, 16))
}
// The rate-limit key for a client address. One IPv6 subscriber usually holds a whole /64,
// so an IPv6 address is keyed by its /64 prefix; an IPv4 address is keyed exactly.
// Cloudflare supplies CF-Connecting-IP; a missing or unreadable value still gets a bucket.
export function ingressSource(ip: string | null): string {
  if (!ip) return 'unknown'
  const value = ip
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/%.*$/, '')
  const v4 = ipv4(value)
  if (v4) return 'v4:' + v4.join('.')
  const v6 = value.includes(':') ? ipv6Groups(value) : null
  if (!v6) return 'raw:' + value
  // An IPv4-mapped address is the IPv4 client itself.
  if (v6.slice(0, 5).every(g => g === 0) && v6[5] === 0xffff)
    return 'v4:' + [v6[6] >> 8, v6[6] & 255, v6[7] >> 8, v6[7] & 255].join('.')
  return (
    'v6:' +
    v6
      .slice(0, 4)
      .map(g => g.toString(16))
      .join(':') +
    '::/64'
  )
}

// Raw IP addresses are neither persisted nor logged; only a digest of the source key reaches the limiter.
export async function admitIngress(request: Request, env: ManagedEnv, kind: IngressKind): Promise<void> {
  const limiter = kind === 'oauth' ? env.AUTH_INGRESS : env.PUSH_INGRESS
  if (!limiter || !env.INGRESS_GLOBAL) fail('ingress_not_configured', 503)
  const ip = request.headers.get('cf-connecting-ip')
  if (ip && ip.length > 64) fail('ingress_rate_limited', 429)
  const local = await limiter.limit({ key: `${kind}:${await hash(ingressSource(ip))}` })
  if (!local.success) fail('ingress_rate_limited', 429)
  const global = await env.INGRESS_GLOBAL.limit({ key: kind })
  if (!global.success) fail('ingress_rate_limited', 429)
}
