import { describe, expect, it } from 'vitest'
import { decodeGmailRaw, parseGmailPushEnvelope } from '../../src/gmail-push'

function b64url(value: string): string {
  return btoa(unescape(encodeURIComponent(value)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

describe('Gmail Pub/Sub payload', () => {
  it('通知ID・購読名・Gmailアドレス・historyIdを取り出す', () => {
    const result = parseGmailPushEnvelope({
      message: {
        data: b64url(JSON.stringify({ emailAddress: 'OWNER@EXAMPLE.COM', historyId: '123456789' })),
        messageId: 'pubsub-1',
        publishTime: '2026-09-24T00:00:00Z',
      },
      subscription: 'projects/p/subscriptions/airbnb-gmail-push',
    })
    expect(result).toEqual({
      pubsubMessageId: 'pubsub-1',
      subscription: 'projects/p/subscriptions/airbnb-gmail-push',
      publishTime: '2026-09-24T00:00:00Z',
      emailAddress: 'owner@example.com',
      historyId: '123456789',
    })
  })

  it('historyIdが数字でなければ拒否する', () => {
    expect(() =>
      parseGmailPushEnvelope({
        message: { data: b64url(JSON.stringify({ emailAddress: 'a@example.com', historyId: '1e9' })), messageId: 'x' },
        subscription: 'projects/p/subscriptions/s',
      }),
    ).toThrow()
  })
  it('数値の履歴IDも正確に正規化し、文字列の64bit IDはそのまま保持する', () => {
    for (const [input, expected] of [
      [9876543210, '9876543210'],
      ['18446744073709551615', '18446744073709551615'],
    ] as const) {
      const note = parseGmailPushEnvelope({
        message: {
          data: b64url(JSON.stringify({ emailAddress: 'owner@example.test', historyId: input })),
          messageId: 'notification',
        },
        subscription: 'projects/test/subscriptions/gmail',
      })
      expect(note.historyId).toBe(expected)
    }
  })
  it.each([null, true, {}, [], 1.5, -1, Number.MAX_SAFE_INTEGER + 1])(
    '履歴IDの暗黙変換や精度損失を拒否する: %j',
    historyId => {
      expect(() =>
        parseGmailPushEnvelope({
          message: {
            data: b64url(JSON.stringify({ emailAddress: 'owner@example.test', historyId })),
            messageId: 'notification',
          },
          subscription: 'projects/test/subscriptions/gmail',
        }),
      ).toThrow()
    },
  )

  it('Gmail rawのbase64urlを復元する', () => {
    expect(decodeGmailRaw(b64url('From: Airbnb <express@airbnb.com>\r\n\r\nhello'))).toContain('express@airbnb.com')
  })
})
