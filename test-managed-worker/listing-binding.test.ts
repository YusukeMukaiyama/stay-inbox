import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { cfg, ids, seed, seedInbox, mockProviders, verifiedNotification, req } from './fixtures'
import { open, inboxAad } from '../src/managed/crypto'
import type { Content, Inbox, ManagedEnv } from '../src/managed/types'

// Draft-only verification settings: guest mail is never sent and Gmail drafts are never created.
const local: ManagedEnv = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
const annex = '99999999-9999-4999-8999-999999999999'
beforeEach(async () => {
  await seed('draft_only')
  await env.DB.prepare('DELETE FROM thread_bindings').run()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
const sync = () =>
  runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
const row = async () =>
  (await env.DB.prepare('SELECT * FROM inbox WHERE message_id=?').bind('gmail-message').first<Inbox>())!
const content = async () => {
  const item = await row()
  return open(local, inboxAad(item), item.content_cipher!) as Promise<Content>
}
const register = (listing: string | null, property = ids.property) =>
  env.DB.prepare('UPDATE properties SET external_listing_id=? WHERE id=?').bind(listing, property).run()
const listingOf = async (property = ids.property) =>
  (await env.DB.prepare('SELECT external_listing_id FROM properties WHERE id=?')
    .bind(property)
    .first<{ external_listing_id: string | null }>())!.external_listing_id
const binding = () =>
  env.DB.prepare('SELECT property_id,approved_by FROM thread_bindings WHERE thread_id=?').bind('gmail-thread').first()
const events = async (event: string) =>
  (await env.DB.prepare('SELECT actor_id,result,property_id FROM audit_events WHERE event=?').bind(event).all()).results
const addAnnex = (listing: string | null) =>
  env.DB.prepare('INSERT INTO properties(id,tenant_id,name,external_listing_id) VALUES(?,?,?,?)')
    .bind(annex, ids.tenant, 'Annex', listing)
    .run()

describe('a new conversation takes the property registered for its Airbnb listing', () => {
  it('binds the conversation and judges it at once, without sending, Gmail drafts or extra reads', async () => {
    await register('123')
    const p = mockProviders({ historyMessage: true })
    expect(await sync()).toEqual({ ok: true })
    expect(await row()).toMatchObject({
      property_id: ids.property,
      status: 'draft_only',
      reason: 'draft_only',
      faq_id: 'wifi',
      suggested_listing_id: '123',
    })
    expect(await binding()).toEqual({ property_id: ids.property, approved_by: 'system:listing' })
    expect(await events('property_auto_bound')).toEqual([
      { actor_id: 'system:listing', result: 'listing_matched', property_id: ids.property },
    ])
    expect((await content()).listingId).toBe('123')
    expect(p.requests.filter(r => /\/messages\/send|\/drafts|api\.line\.me/.test(r.url))).toHaveLength(0)
  }, 15000)
  it('waits for a person when the listing is not registered', async () => {
    mockProviders({ historyMessage: true })
    expect(await sync()).toEqual({ ok: true })
    expect(await row()).toMatchObject({
      property_id: null,
      status: 'review',
      reason: 'property_confirmation_required',
      suggested_listing_id: '123',
    })
    expect(await binding()).toBeNull()
    expect(await events('property_auto_bound')).toEqual([])
  })
  it('never uses a listing registered by another organization', async () => {
    await register('123', ids.foreignProperty)
    mockProviders({ historyMessage: true })
    expect(await sync()).toEqual({ ok: true })
    expect(await row()).toMatchObject({ property_id: null, reason: 'property_confirmation_required' })
    expect(await binding()).toBeNull()
  })
  it('ignores a listing address that the guest typed', async () => {
    await register('123')
    const html = verifiedNotification(
      'Is it <a href="https://www.airbnb.com/rooms/123">https://www.airbnb.com/rooms/123</a> ?',
    ).replace('<a href="https://www.airbnb.com/rooms/123"><h2>', '<a href="https://www.airbnb.com/rooms/456"><h2>')
    mockProviders({ historyMessage: true, html })
    expect(await sync()).toEqual({ ok: true })
    expect(await row()).toMatchObject({
      property_id: null,
      reason: 'property_confirmation_required',
      suggested_listing_id: '456',
    })
    expect(await binding()).toBeNull()
  })
})

describe('confirming the property can remember the listing', () => {
  const confirm = async (body: Record<string, unknown>) =>
    req('/api/inbox/' + (await row()).id + '/property', 'POST', body)
  it('registers the listing for the chosen property when asked', async () => {
    mockProviders({ historyMessage: true })
    await sync()
    expect((await confirm({ propertyId: ids.property, rememberListing: true })).status).toBe(200)
    expect(await listingOf()).toBe('123')
    expect(await events('listing_registered')).toEqual([
      { actor_id: ids.user, result: 'confirmation', property_id: ids.property },
    ])
    expect(await row()).toMatchObject({ property_id: ids.property })
    expect(await binding()).toEqual({ property_id: ids.property, approved_by: ids.user })
  }, 15000)
  it('confirms without registering when not asked', async () => {
    mockProviders({ historyMessage: true })
    await sync()
    expect((await confirm({ propertyId: ids.property })).status).toBe(200)
    expect(await listingOf()).toBeNull()
    expect(await events('listing_registered')).toEqual([])
  }, 15000)
  it('refuses, and changes nothing, when the listing belongs to another property or the property has another listing', async () => {
    mockProviders({ historyMessage: true })
    await sync()
    await addAnnex('123')
    let r = await confirm({ propertyId: ids.property, rememberListing: true })
    expect(r.status).toBe(409)
    expect(await r.json()).toEqual({ error: 'listing_registration_conflict' })
    await env.DB.prepare('DELETE FROM properties WHERE id=?').bind(annex).run()
    await register('777')
    r = await confirm({ propertyId: ids.property, rememberListing: true })
    expect(r.status).toBe(409)
    expect(await r.json()).toEqual({ error: 'listing_registration_conflict' })
    expect(await listingOf()).toBe('777')
    expect(await row()).toMatchObject({ property_id: null, reason: 'property_confirmation_required' })
    expect(await binding()).toBeNull()
    expect(await events('listing_registered')).toEqual([])
  })
  it('cannot remember a listing for mail stored before listings were read from the notification', async () => {
    await seedInbox('review')
    const r = await req('/api/inbox/' + ids.item + '/property', 'POST', {
      propertyId: ids.property,
      rememberListing: true,
    })
    expect(r.status).toBe(409)
    expect(await r.json()).toEqual({ error: 'listing_unknown' })
    expect(await listingOf()).toBeNull()
  })
})

describe('the owner registers the listing in the property settings', () => {
  const path = '/api/properties/' + ids.property + '/listing'
  it('registers and clears the listing with an audit record', async () => {
    expect((await req(path, 'PUT', { externalListingId: '789' })).status).toBe(200)
    expect(await listingOf()).toBe('789')
    expect((await req(path, 'PUT', { externalListingId: null })).status).toBe(200)
    expect(await listingOf()).toBeNull()
    expect(await events('listing_registered')).toEqual([
      { actor_id: ids.user, result: 'settings', property_id: ids.property },
    ])
    expect(await events('listing_cleared')).toEqual([
      { actor_id: ids.user, result: 'settings', property_id: ids.property },
    ])
  })
  it('rejects viewers, malformed IDs and a listing that belongs to another property', async () => {
    expect((await req(path, 'PUT', { externalListingId: '789' }, true)).status).toBe(403)
    expect((await req(path, 'PUT', { externalListingId: '12a' })).status).toBe(400)
    await addAnnex('555')
    const r = await req(path, 'PUT', { externalListingId: '555' })
    expect(r.status).toBe(409)
    expect(await r.json()).toEqual({ error: 'listing_registration_conflict' })
    expect(await listingOf()).toBeNull()
  })
})
