// Pure admission checks shared by offline preparation and the guarded staging deploy.
import { parse } from 'jsonc-parser'

export const REFERENCE_FLAGS = [
  'LINE_QUESTIONS_ONLY_ENABLED',
  'REFERENCE_REPLIES_ENABLED',
  'REFERENCE_REPLIES_LINE_ENABLED',
] as const

export function referenceVarsTransition(before: Record<string, string>, after: Record<string, string>) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  if (
    [...keys].some(
      k =>
        before[k] !== after[k] &&
        !(
          [...REFERENCE_FLAGS, 'LINE_AUDIT_EMAIL', 'DAILY_AUDIT_ENABLED', 'DAILY_AUDIT_START_AT'] as readonly string[]
        ).includes(k),
    )
  )
    return false
  // Both launch and emergency disable require an explicit, coherent target.
  return (
    after.LINE_QUESTIONS_ONLY_ENABLED === 'true' &&
    ['true', 'false'].includes(after.REFERENCE_REPLIES_ENABLED) &&
    after.REFERENCE_REPLIES_LINE_ENABLED === after.REFERENCE_REPLIES_ENABLED
  )
}

export function prepareReferenceRelease(source: string) {
  const c = parse(source)
  if (!c || typeof c !== 'object' || !c.vars || c.ai !== undefined) throw Error('reference_base_config_invalid')
  const rollback = structuredClone(c)
  for (const key of REFERENCE_FLAGS) {
    c.vars[key] = 'true'
    rollback.vars[key] = 'false'
  }
  // Stop speculative replies without bringing back system/host LINE alerts.
  rollback.vars.LINE_QUESTIONS_ONLY_ENABLED = 'true'
  c.ai = { binding: 'AI' }
  // Query parameters contain OAuth codes; redact them in both logs and traces.
  c.observability = {
    ...c.observability,
    enabled: true,
    redact_query_string: true,
    traces: { enabled: true, head_sampling_rate: 0.1 },
  }
  return { release: c, rollback }
}

export function validAiBindings(bindings: readonly { type: string; name: string }[], enabled: boolean) {
  const ai = bindings.filter(b => b.type === 'ai')
  return enabled ? ai.length === 1 && ai[0].name === 'AI' : ai.length === 0
}
