import { WorkerEntrypoint } from 'cloudflare:workers'
import { db } from './db'
import { rotateEncryptionBatch, keyInventory } from './key-rotation'
import { PUSH_STALE_SQL, WATCH_RENEWAL_STALE_MS } from './push-health'
import type { ManagedEnv } from './types'

// No HTTP route, user session, tenant selector, arbitrary SQL, or message data.
// Only an operator-owned Worker with an explicit service binding can call this entrypoint.
export class Operations extends WorkerEntrypoint<ManagedEnv> {
  async snapshot() {
    const now = Date.now()
    const rows = await db(this.env).batch([
      db(this.env).prepare(
        `SELECT COUNT(*) AS n FROM connections c JOIN tenants t ON t.id=c.tenant_id WHERE t.status='active' AND c.status='reconnect_required'`,
      ),
      db(this.env).prepare(
        `SELECT COUNT(*) AS n FROM connections c JOIN tenants t ON t.id=c.tenant_id WHERE t.status='active' AND c.status='degraded'`,
      ),
      db(this.env)
        .prepare(
          `SELECT COUNT(*) AS n FROM connections WHERE status IN ('active','degraded') AND (watch_expires_at IS NULL OR watch_expires_at<?)`,
        )
        .bind(now + 86400000),
      db(this.env)
        .prepare(`SELECT COUNT(*) AS n FROM connections WHERE ${PUSH_STALE_SQL}`)
        .bind(now, now - WATCH_RENEWAL_STALE_MS),
      db(this.env)
        .prepare(
          `SELECT COUNT(*) AS n FROM inbox WHERE urgent=1 AND status IN ('review','draft_only') AND expires_at>?`,
        )
        .bind(now),
      db(this.env).prepare(`SELECT COUNT(*) AS n FROM inbox WHERE status IN ('sending','send_unknown')`),
      db(this.env)
        .prepare(
          `SELECT COUNT(*) AS n FROM usage WHERE bucket=? AND ((metric='messages' AND value>=400) OR (metric='jev_calls' AND value>=160) OR (metric='ai_input_chars' AND value>=1600000) OR (metric='draft_calls' AND value>=24) OR (metric='send_attempts' AND value>=80))`,
        )
        .bind(new Date(now).toISOString().slice(0, 10)),
    ])
    const codes = [
      'reconnect_required',
      'connection_degraded',
      'watch_expiring',
      'sync_stale',
      'urgent_review',
      'send_unknown',
      'quota_near_limit',
    ] as const
    const signals = codes
      .map((code, i) => ({ code, count: Number((rows[i].results[0] as { n: number }).n) }))
      .filter(s => s.count > 0)
    return { observedAt: now, signals }
  }
  rotateKeys() {
    return rotateEncryptionBatch(this.env)
  }
  keyInventory() {
    return keyInventory(this.env)
  }
}
