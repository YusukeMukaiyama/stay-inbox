import { DurableObject } from 'cloudflare:workers'
import { z } from 'zod'
import type { Operations } from '../managed/operator'
import type { OpsBindings } from '../../ops-configuration'

export type OpsEnv = Omit<OpsBindings, 'CONTROL'> & { CONTROL: Service<Operations>; OPS_ALERT_URL?: string }
const Signal = z
  .object({
    code: z.enum([
      'reconnect_required',
      'connection_degraded',
      'watch_expiring',
      'sync_stale',
      'urgent_review',
      'send_unknown',
      'quota_near_limit',
      'application_unavailable',
      'key_rotation_failed',
    ]),
    count: z.number().int().nonnegative(),
  })
  .strict()
const Snapshot = z.object({ observedAt: z.number().int().nonnegative(), signals: z.array(Signal).max(9) }).strict()
type Notice = { state: 'firing' | 'resolved'; signals: z.infer<typeof Signal>[] }
interface Delivery {
  fingerprint: string
  deliveredAt: number
}
async function rpcDeadline<T extends Disposable, R>(call: () => Promise<T>, extract: (remote: T) => R) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const response = call().then(remote => {
    // The handler stays attached after a deadline, disposing a late response as well.
    try {
      return extract(remote)
    } finally {
      remote[Symbol.dispose]?.()
    }
  })
  try {
    return await Promise.race([
      response,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('operator_rpc_timeout')), 10000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export class OpsMonitor extends DurableObject<OpsEnv> {
  private running: Promise<void> | null = null
  async check(): Promise<void> {
    if (this.running) return this.running
    const task = this.checkInternal()
    this.running = task
    try {
      await task
    } finally {
      this.running = null
    }
  }
  private async checkInternal(): Promise<void> {
    if (this.env.MONITOR_ENABLED !== 'true') return
    if (!this.env.OPS_ALERT_URL) throw new Error('monitor_destination_missing')
    const destination = new URL(this.env.OPS_ALERT_URL)
    // This secret is operator configuration, never supplied by a tenant/mail/FAQ.
    if (
      destination.protocol !== 'https:' ||
      destination.username ||
      destination.password ||
      !destination.hostname.includes('.') ||
      /\.(invalid|test|localhost)$/.test(destination.hostname)
    )
      throw new Error('monitor_destination_invalid')
    let snapshot: z.infer<typeof Snapshot>
    try {
      snapshot = await rpcDeadline(
        () => this.env.CONTROL.snapshot(),
        remote => Snapshot.parse(remote),
      )
      if (Math.abs(Date.now() - snapshot.observedAt) > 120000) throw new Error('stale_snapshot')
    } catch {
      snapshot = { observedAt: Date.now(), signals: [{ code: 'application_unavailable', count: 1 }] }
    }
    if (this.env.ROTATION_ENABLED === 'true' && !snapshot.signals.some(s => s.code === 'application_unavailable')) {
      try {
        for (let i = 0; i < 4; i++) {
          const complete = await rpcDeadline(
            () => this.env.CONTROL.rotateKeys(),
            remote => remote.sweepComplete,
          )
          if (complete) {
            const inventory = await rpcDeadline(
              () => this.env.CONTROL.keyInventory(),
              remote =>
                z
                  .object({ fields: z.number().int().nonnegative(), oldKeyFields: z.number().int().nonnegative() })
                  .parse(remote),
            )
            console.info(JSON.stringify({ event: 'managed_key_rotation_sweep', ...inventory }))
            break
          }
        }
      } catch {
        snapshot.signals.push({ code: 'key_rotation_failed', count: 1 })
      }
    }
    // Sort/validate a fixed allowlist. No provider errors, tenant IDs, keys, addresses, or body text.
    const signals = snapshot.signals.filter(s => s.count > 0).sort((a, b) => a.code.localeCompare(b.code))
    const notice: Notice = { state: signals.length ? 'firing' : 'resolved', signals }
    const fingerprint = JSON.stringify(notice)
    const prior = await this.ctx.storage.get<Delivery>('delivery')
    if (!signals.length && !prior) return
    if (prior?.fingerprint === fingerprint && (!signals.length || prior.deliveredAt > Date.now() - 3600000)) return
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 10000)
    try {
      const response = await fetch(destination, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'managed_operations', ...notice, observedAt: snapshot.observedAt }),
      })
      await response.body?.cancel()
      if (!response.ok) throw new Error('monitor_delivery_failed')
    } finally {
      clearTimeout(timer)
    }
    // Persist only after successful acknowledgement. An unknown webhook result can be delivered again.
    await this.ctx.storage.put('delivery', { fingerprint, deliveredAt: Date.now() } satisfies Delivery)
  }
}
export default {
  fetch() {
    return new Response('not_found', { status: 404 })
  },
  async scheduled(_controller: ScheduledController, env: OpsEnv): Promise<void> {
    if (env.MONITOR_ENABLED !== 'true') return
    try {
      await env.ALERTS.getByName('operator').check()
    } catch {
      console.error(JSON.stringify({ event: 'managed_monitor_failed' }))
      throw new Error('monitor_failed')
    }
  },
} satisfies ExportedHandler<OpsEnv>
