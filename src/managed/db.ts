import type { ManagedEnv, Auth, Connection, Inbox, Property, Faq } from './types'
import { fail, FaqSchema } from './types'

// Primary-bound reads prevent stale authorization/config reads when replicas are enabled later.
export function db(env: ManagedEnv) {
  return env.DB.withSession('first-primary')
}
export async function connection(env: ManagedEnv, id: string, tenantId?: string): Promise<Connection> {
  const row = tenantId
    ? await db(env)
        .prepare('SELECT * FROM connections WHERE id=? AND tenant_id=?')
        .bind(id, tenantId)
        .first<Connection>()
    : await db(env).prepare('SELECT * FROM connections WHERE id=?').bind(id).first<Connection>()
  if (!row) fail('connection_not_found', 404)
  return row
}
export async function property(env: ManagedEnv, tenant: string, id: string): Promise<Property> {
  const row = await db(env)
    .prepare('SELECT * FROM properties WHERE tenant_id=? AND id=?')
    .bind(tenant, id)
    .first<Property>()
  if (!row) fail('property_not_found', 404)
  return row
}
export async function inbox(env: ManagedEnv, tenant: string, id: string): Promise<Inbox> {
  const row = await db(env).prepare('SELECT * FROM inbox WHERE tenant_id=? AND id=?').bind(tenant, id).first<Inbox>()
  if (!row) fail('inbox_not_found', 404)
  return row
}
export async function faqs(env: ManagedEnv, p: Property): Promise<Faq[]> {
  const rows = await db(env)
    .prepare(
      'SELECT faq_id,language,category,patterns_json,template,auto_send_ok,translations_json FROM faq_versions WHERE tenant_id=? AND property_id=? AND revision=? ORDER BY faq_id LIMIT 201',
    )
    .bind(p.tenant_id, p.id, p.faq_revision)
    .all<{
      faq_id: string
      language: 'en' | 'ja'
      category: Faq['category']
      patterns_json: string
      template: string
      auto_send_ok: number
      translations_json: string | null
    }>()
  if (rows.results.length > 200) fail('faq_limit', 409)
  return rows.results.map(r =>
    FaqSchema.parse({
      id: r.faq_id,
      language: r.language,
      category: r.category,
      patterns: JSON.parse(r.patterns_json),
      template: r.template,
      autoSendOk: r.auto_send_ok === 1,
      ...(r.translations_json ? { reviewedTranslations: JSON.parse(r.translations_json) } : {}),
    }),
  )
}
export interface Audit {
  tenantId: string
  event: string
  actorId: string
  result: string
  propertyId?: string | null
  connectionId?: string | null
  inboxId?: string | null
  faqRevision?: number | null
  configRevision?: number | null
  factsRevision?: number | null
  decision?: unknown
}
export function auditStatement(env: ManagedEnv, a: Audit) {
  return db(env)
    .prepare(
      'INSERT INTO audit_events(id,tenant_id,property_id,connection_id,inbox_id,event,actor_id,faq_revision,config_revision,facts_revision,decision_json,result,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    .bind(
      crypto.randomUUID(),
      a.tenantId,
      a.propertyId ?? null,
      a.connectionId ?? null,
      a.inboxId ?? null,
      a.event,
      a.actorId,
      a.faqRevision ?? null,
      a.configRevision ?? null,
      a.factsRevision ?? null,
      a.decision ? JSON.stringify(a.decision) : null,
      a.result,
      Date.now(),
    )
}
export async function audit(env: ManagedEnv, a: Audit): Promise<void> {
  await auditStatement(env, a).run()
}
export async function quota(
  env: ManagedEnv,
  tenant: string,
  metric: string,
  limit: number,
  delta = 1,
  bucket = new Date().toISOString().slice(0, 10),
): Promise<boolean> {
  if (delta < 0 || delta > limit) return false
  const row = await db(env)
    .prepare(
      `INSERT INTO usage(tenant_id,bucket,metric,value) VALUES(?,?,?,?)
    ON CONFLICT(tenant_id,bucket,metric) DO UPDATE SET value=usage.value+excluded.value
    WHERE usage.value+excluded.value<=? RETURNING value`,
    )
    .bind(tenant, bucket, metric, delta, limit)
    .first()
  return Boolean(row)
}
export function requireRole(auth: Auth, roles: Auth['role'][]): void {
  if (!roles.includes(auth.role)) fail('forbidden', 403)
}
