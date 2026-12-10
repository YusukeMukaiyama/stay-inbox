import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg } from './fixtures'
import worker from '../src/managed/index'
import { inquiryNotificationCard } from '../src/managed/line-notifications'
import { cardTexts } from '../src/managed/line-presentation'
import { inbox } from '../src/managed/db'
import { ContentSchema } from '../src/managed/types'
import { open, inboxAad } from '../src/managed/crypto'
import type { LinePreviewDto } from '../src/managed/ui-contracts'
const local = () =>
  ({
    ...cfg,
    LINE_NOTIFICATIONS_ENABLED: 'false',
    LINE_CHANNEL_ACCESS_TOKEN: undefined,
  }) as typeof cfg
const get = (session = 'session-owner-00000000000000000000000000000') =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + '/api/inbox/' + ids.item + '/line-preview', {
      headers: { cookie: '__Host-managed_session=' + session },
    }),
    local(),
  )
beforeEach(async () => {
  await seed('draft_only')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
it('previews the exact delivery card while paused, without a route, network or delivery writes', async () => {
  await seedInbox('draft_only', ids.item, 'preview', Date.now(), {
    body: 'PRIVATE GUEST CONTACT secret@example.test',
    draft: 'Wi-Fi: Guest / private-password',
  })
  const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first()
  const result = await get()
  expect(result.status).toBe(200)
  const data = (await result.json()) as LinePreviewDto
  expect(data).toMatchObject({ lineEnabled: false, sendPerformed: false })
  expect(JSON.stringify(data)).not.toContain('secret@example.test')
  expect(JSON.stringify(data)).not.toContain('reply.airbnb.com')
  const item = await inbox(local(), ids.tenant, ids.item),
    content = ContentSchema.parse(await open(local(), inboxAad(item), item.content_cipher!)),
    card = await inquiryNotificationCard(local(), item, content)
  expect(data.body).toEqual(cardTexts(card.contents.body))
  expect(data.heading).toEqual(cardTexts(card.contents.header))
  // The reply text sits in its own panel and is part of the preview.
  expect(data.body).toContain('Wi-Fi: Guest / private-password')
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM line_outbox').first()).toEqual({ n: 0 })
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first()).toEqual(before)
  expect(fetch).not.toHaveBeenCalled()
})
it('requires authenticated tenant access and retained content', async () => {
  await seedInbox()
  expect((await get('invalid')).status).toBe(401)
  await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.viewer).run()
  expect((await get('session-viewer-0000000000000000000000000000')).status).toBe(404)
  await env.DB.prepare('UPDATE inbox SET expires_at=1 WHERE id=?').bind(ids.item).run()
  expect((await get()).status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
})
it('does not expose a draft when a safety or parsing stop blocks its notification', async () => {
  await seedInbox('review', ids.item, 'blocked', Date.now(), { draft: 'DO NOT SHOW THIS DRAFT' })
  await env.DB.prepare("UPDATE inbox SET reason='mail_context_ambiguous' WHERE id=?").bind(ids.item).run()
  const data = (await (await get()).json()) as LinePreviewDto
  expect(JSON.stringify(data)).not.toContain('DO NOT SHOW THIS DRAFT')
  expect(data.heading).toContain('確認が必要です')
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['sent', 'メール送信済み'],
  ['closed', '対応済みと記録。メール送信済みとは限りません'],
  ['send_unknown', 'メールの送信結果は未確認'],
] as const)('reports the saved delivery state accurately when previewing %s', async (status, label) => {
  await seedInbox(status)
  const data = (await (await get()).json()) as LinePreviewDto
  expect(data.heading).toContain(label)
  expect(data.heading).not.toContain('ゲストへのメールは送信していません')
  expect(data.sendPerformed).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
})

it('hides retained legacy FAQ drafts after a property version changes even without replySupport', async () => {
  await seedInbox('draft_only')
  await env.DB.prepare('UPDATE properties SET faq_revision=2 WHERE id=?').bind(ids.property).run()
  const data = (await (await get()).json()) as LinePreviewDto
  expect(data.heading).not.toContain('返信案ができました')
  expect(data.body.join('\n')).not.toContain('private-password')
  expect(data.body.join('\n')).toContain('物件情報の確認が必要です。')
  expect(fetch).not.toHaveBeenCalled()
})
