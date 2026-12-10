import { db } from './db'
import { liveScopeKey, type LiveScope } from './live-review'
import type { ManagedEnv } from './types'

export async function liveQuotaUsage(env: ManagedEnv, scope: LiveScope): Promise<{ reads: number; line: number }> {
  const rows = await db(env)
    .prepare("SELECT metric,value FROM live_review_budgets WHERE scope_hash=? AND metric IN ('reads','line')")
    .bind(await liveScopeKey(scope))
    .all<{ metric: 'reads' | 'line'; value: number }>()
  const usage = { reads: 0, line: 0 }
  for (const row of rows.results) usage[row.metric] = row.value
  return usage
}
