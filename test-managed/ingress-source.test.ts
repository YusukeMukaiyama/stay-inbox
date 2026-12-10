import { describe, expect, it } from 'vitest'
import { ingressSource } from '../src/managed/ingress'

describe('ingress source key', () => {
  it('keys every address in one IPv6 /64 together, whatever its spelling', () => {
    const key = ingressSource('2001:db8:1:2::1')
    for (const ip of [
      '2001:db8:1:2:ffff:ffff:ffff:ffff',
      '2001:0DB8:0001:0002:0:0:0:9',
      '[2001:db8:1:2::abcd]',
      '2001:db8:1:2::5%eth0',
    ])
      expect(ingressSource(ip)).toBe(key)
    expect(key).toBe('v6:2001:db8:1:2::/64')
  })
  it('separates neighbouring /64 prefixes and keys IPv4 exactly', () => {
    expect(ingressSource('2001:db8:1:3::1')).not.toBe(ingressSource('2001:db8:1:2::1'))
    expect(ingressSource('203.0.113.5')).toBe('v4:203.0.113.5')
    expect(ingressSource('203.0.113.6')).not.toBe(ingressSource('203.0.113.5'))
    // An IPv4-mapped IPv6 address is that IPv4 client.
    expect(ingressSource('::ffff:203.0.113.5')).toBe('v4:203.0.113.5')
    expect(ingressSource('::ffff:cb00:7105')).toBe('v4:203.0.113.5')
  })
  it('still gives a missing or unreadable address a bucket of its own', () => {
    expect(ingressSource(null)).toBe('unknown')
    expect(ingressSource('')).toBe('unknown')
    for (const ip of ['1::2::3', '2001:db8::1::', '12345::1', '256.1.1.1', 'not-an-ip'])
      expect(ingressSource(ip).startsWith('raw:')).toBe(true)
    expect(ingressSource('::')).toBe('v6:0:0:0:0::/64')
  })
})
