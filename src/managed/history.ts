import { GmailClient } from './gmail'
import { audit, db } from './db'
import { liveScopeKey, type LiveScope } from './live-review'
import { fail, ManagedError, type Connection, type ManagedEnv } from './types'

interface Page {
  ids: string[]
  offset: number
  next?: string
  historyId?: string
}
type Scan = (
  | { kind: 'history'; start: string }
  | { kind: 'recovery'; baseline: string; after: number; before: number; labelId?: string }
) & { token?: string; page?: Page }
export const SCAN_KEY = 'sync_scan'
export const MAX_MESSAGES_PER_SLICE = 5
const MAX_PAGES_PER_SLICE = 5
export interface HistoryStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  transaction<T>(fn: (txn: Pick<HistoryStorage, 'put' | 'delete'>) => Promise<T>): Promise<T>
}
export function scopedHistoryStorage(storage: DurableObjectStorage, prefix: string): HistoryStorage {
  return {
    get: key => storage.get(prefix + key),
    put: (key, value) => storage.put(prefix + key, value),
    delete: key => storage.delete(prefix + key),
    transaction: fn =>
      storage.transaction(txn =>
        fn({ put: (key, value) => txn.put(prefix + key, value), delete: key => txn.delete(prefix + key) }),
      ),
  }
}

export function watchNeedsRenewal(c: Pick<Connection, 'watch_expires_at' | 'watch_renewed_at'>): boolean {
  return (
    !c.watch_expires_at ||
    c.watch_expires_at < Date.now() + 86400000 ||
    !c.watch_renewed_at ||
    c.watch_renewed_at < Date.now() - 12 * 3600000
  )
}

async function recordWatch(env: ManagedEnv, c: Connection, expiration: number): Promise<void> {
  await db(env)
    .prepare('UPDATE connections SET watch_expires_at=?,watch_renewed_at=? WHERE tenant_id=? AND id=?')
    .bind(expiration, Date.now(), c.tenant_id, c.id)
    .run()
}

export async function renewMailboxWatch(env: ManagedEnv, c: Connection, gmail: GmailClient, labelId?: string) {
  if (!env.PUBSUB_TOPIC) fail('pubsub_topic_missing', 503)
  const watch = await gmail.watch(env.PUBSUB_TOPIC, labelId)
  await recordWatch(env, c, Number(watch.expiration))
  return watch.historyId
}

export async function syncMailboxHistory(
  env: ManagedEnv,
  c: Connection,
  gmail: GmailClient,
  storage: HistoryStorage,
  process: (id: string, recovery: boolean) => Promise<void>,
): Promise<boolean> {
  let cursor = await storage.get<string>('history')
  if (!env.PUBSUB_TOPIC) fail('pubsub_topic_missing', 503)
  if (!cursor || watchNeedsRenewal(c)) {
    const historyId = await renewMailboxWatch(env, c, gmail)
    if (!cursor) {
      // Fresh connections baseline only: never automatically answer historical inbox messages.
      await storage.put('history', historyId)
      cursor = historyId
    }
  }
  return historySlice(storage, gmail, {
    cursor,
    topic: env.PUBSUB_TOPIC,
    process,
    recoveryAudit: () =>
      audit(env, {
        tenantId: c.tenant_id,
        connectionId: c.id,
        event: 'history_recovery',
        actorId: 'system',
        result: 'review_only',
      }),
  })
}

export async function syncIntakeHistory(
  env: ManagedEnv,
  c: Connection,
  gmail: GmailClient,
  durableStorage: DurableObjectStorage,
  scope: LiveScope,
  process: (id: string) => Promise<void>,
): Promise<{ complete: boolean; limited: boolean }> {
  const storage = scopedHistoryStorage(durableStorage, 'live:' + (await liveScopeKey(scope)) + ':')
  if (!env.PUBSUB_TOPIC) fail('pubsub_topic_missing', 503)
  let cursor = await storage.get<string>('history')
  if (!cursor) {
    const watch = await gmail.watch(env.PUBSUB_TOPIC, scope.labelId)
    const baseline = watch.historyId
    await storage.transaction(async txn => {
      await txn.put('history', baseline)
      await txn.put(SCAN_KEY, {
        kind: 'recovery',
        baseline,
        after: scope.after,
        before: Math.min(scope.before, Math.floor(Date.now() / 1000) + 1),
        labelId: scope.labelId,
      })
    })
    await recordWatch(env, c, Number(watch.expiration))
    cursor = baseline
  } else if (watchNeedsRenewal(c)) {
    await renewMailboxWatch(env, c, gmail, scope.labelId)
  }
  try {
    const complete = await historySlice(storage, gmail, {
      cursor,
      topic: env.PUBSUB_TOPIC,
      window: { after: scope.after, before: scope.before, labelId: scope.labelId },
      // The approved intake window is eligible for draft assessment during catch-up.
      process,
      recoveryAudit: () =>
        audit(env, {
          tenantId: c.tenant_id,
          connectionId: c.id,
          event: 'live_review_catchup',
          actorId: 'system',
          result: 'draft_only',
        }),
    })
    return { complete, limited: false }
  } catch (error) {
    if (!(error instanceof ManagedError && error.code === 'live_review_limit_reached')) throw error
    // Leave the persisted page and offset available for the next intake slice.
    return { complete: true, limited: true }
  }
}

// Persist a fetched page before effects, then checkpoint every message. Replays
// still pass through the inbox unique key and irreversible send ledger.
export async function historySlice(
  storage: HistoryStorage,
  gmail: GmailClient,
  options: {
    cursor: string
    topic: string
    process: (id: string, recovery: boolean) => Promise<void>
    recoveryAudit: () => Promise<void>
    window?: { after: number; before: number; labelId: string }
  },
): Promise<boolean> {
  let scan = (await storage.get<Scan>(SCAN_KEY)) ?? { kind: 'history', start: options.cursor }
  let processed = 0,
    pages = 0
  const deadline = Date.now() + 15000
  while (processed < MAX_MESSAGES_PER_SLICE && pages < MAX_PAGES_PER_SLICE && Date.now() < deadline) {
    if (!scan.page) {
      try {
        if (scan.kind === 'history') {
          const result = await gmail.history(scan.start, scan.token, options.window?.labelId)
          scan.page = {
            ids: [...new Set(result.history.flatMap(h => (h.messagesAdded ?? []).map(m => m.message.id)))],
            offset: 0,
            next: result.nextPageToken,
            historyId: result.historyId,
          }
        } else {
          const result = await gmail.recent(scan.token, {
            after: scan.after,
            before: scan.before,
            labelId: scan.labelId,
          })
          scan.page = { ids: result.messages.map(m => m.id), offset: 0, next: result.nextPageToken }
        }
        pages++
        await storage.put(SCAN_KEY, scan)
      } catch (error) {
        if (error instanceof ManagedError && error.code === 'history_expired' && scan.kind === 'history') {
          const baseline = await gmail.watch(options.topic, options.window?.labelId)
          const before = Math.floor(Date.now() / 1000) + 1
          scan = options.window
            ? {
                kind: 'recovery',
                baseline: baseline.historyId,
                ...options.window,
                before: Math.min(before, options.window.before),
              }
            : { kind: 'recovery', baseline: baseline.historyId, after: before - 7 * 86400, before }
          await storage.put(SCAN_KEY, scan)
          continue
        }
        if (error instanceof ManagedError && error.code === 'gmail_page_token_invalid' && scan.token) {
          // Restart the same scan when Gmail invalidates a page token; cursor stays put.
          delete scan.token
          delete scan.page
          await storage.put(SCAN_KEY, scan)
          return false
        }
        throw error
      }
    }
    const page = scan.page
    while (page.offset < page.ids.length && processed < MAX_MESSAGES_PER_SLICE && Date.now() < deadline) {
      await options.process(page.ids[page.offset], scan.kind === 'recovery')
      page.offset++
      processed++
      await storage.put(SCAN_KEY, scan)
    }
    if (page.offset < page.ids.length) break
    if (page.next) {
      scan.token = page.next
      delete scan.page
      await storage.put(SCAN_KEY, scan)
    } else {
      if (scan.kind === 'recovery') await options.recoveryAudit()
      const cursor = scan.kind === 'recovery' ? scan.baseline : page.historyId!
      await storage.transaction(async txn => {
        await txn.put('history', cursor)
        await txn.delete(SCAN_KEY)
      })
      return true
    }
  }
  return false
}
