import { z } from 'zod'
import { readJsonLimited } from '../http'
import { db, property, faqs, auditStatement, quota, requireRole } from './db'
import { open, seal } from './crypto'
import { FactsSchema, FaqSchema, fail, type Auth, type ManagedEnv, type Facts, type Faq, type Property } from './types'
import type { ImportPreviewDto } from './ui-contracts'

export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly'
const grantAad = (a: Auth) => `sheets:${a.tenantId}:${a.userId}`
const importAad = (a: Auth, p: string, kind: string) => `property-import:${a.tenantId}:${p}:${kind}`
export async function saveSheetsGrant(env: ManagedEnv, auth: Auth, refresh: string) {
  await db(env).batch([
    db(env)
      .prepare(
        'INSERT INTO sheets_connections(tenant_id,user_id,token_cipher,updated_at) VALUES(?,?,?,?) ON CONFLICT(tenant_id,user_id) DO UPDATE SET token_cipher=excluded.token_cipher,updated_at=excluded.updated_at',
      )
      .bind(auth.tenantId, auth.userId, await seal(env, grantAad(auth), { refresh_token: refresh }), Date.now()),
    auditStatement(env, {
      tenantId: auth.tenantId,
      event: 'sheets_connected',
      actorId: auth.userId,
      result: 'readonly',
    }),
  ])
}
// Only an ID is extracted; arbitrary URL hosts, redirects and user-supplied fetch URLs
// are never followed. All network reads use the fixed Google Sheets API origin.
export function sheetId(value: string): string {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    fail('sheets_url_invalid')
  }
  const id = u.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]{20,150})(?:\/|$)/)?.[1]
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com' || u.port || u.username || u.password || !id)
    fail('sheets_url_invalid')
  return id
}
export function listingId(value: string): string {
  if (/^\d{1,20}$/.test(value.trim())) return value.trim()
  try {
    const u = new URL(value.trim())
    const id = u.pathname.match(/^\/rooms\/(\d{1,20})(?:\/|$)/)?.[1]
    if (
      u.protocol === 'https:' &&
      /^(www\.)?airbnb\.(com|jp)$/.test(u.hostname) &&
      !u.port &&
      !u.username &&
      !u.password &&
      id
    )
      return id
  } catch {
    /* fixed validation error */
  }
  fail('listing_url_invalid')
}
const cell = z.union([z.string(), z.number(), z.boolean()]).transform(String)
const Values = z.array(z.array(cell).max(7)).max(202)
function table(raw: unknown, columns: string[], max: number): string[][] {
  const rows = Values.parse(raw)
  if (rows[0]?.join('|') !== columns.join('|')) fail('sheets_columns_invalid')
  if (rows.length > max + 1) fail('sheets_rows_exceeded')
  return rows
    .slice(1)
    .filter(r => r.some(v => v.trim()))
    .map(row => {
      if (row.length > columns.length || row.some(v => /^\s*[=+@]/.test(v))) fail('sheets_formula_rejected')
      return Array.from({ length: columns.length }, (_, i) => row[i] ?? '')
    })
}
export function parseSheetTables(factsRaw: unknown, faqsRaw: unknown): { facts: Facts; faqs: Faq[] } {
  const factRows = table(factsRaw, ['key', 'value'], 40),
    faqRows = table(faqsRaw, ['id', 'language', 'category', 'patterns', 'template', 'auto_send_ok'], 200)
  if (new Set(factRows.map(r => r[0])).size !== factRows.length) fail('sheets_keys_duplicate')
  const facts = FactsSchema.parse(Object.fromEntries(factRows.map(r => [r[0], r[1]])))
  const items = faqRows.map(r =>
    FaqSchema.parse({
      id: r[0],
      language: r[1],
      category: r[2],
      patterns: r[3]
        .split('|')
        .map(v => v.trim())
        .filter(Boolean),
      template: r[4],
      autoSendOk: false,
    }),
  )
  if (new Set(items.map(f => f.id)).size !== items.length) fail('faq_ids_duplicate')
  if (!factRows.length && !items.length) fail('sheets_empty')
  return { facts, faqs: items }
}
async function readTables(env: ManagedEnv, auth: Auth, id: string) {
  const grant = await db(env)
    .prepare('SELECT token_cipher FROM sheets_connections WHERE tenant_id=? AND user_id=?')
    .bind(auth.tenantId, auth.userId)
    .first<{ token_cipher: string }>()
  if (!grant) fail('sheets_connect_required', 409)
  const token = z.object({ refresh_token: z.string() }).parse(await open(env, grantAad(auth), grant.token_cipher))
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
    }),
  })
  if (!response.ok) fail('sheets_reconnect_required', 409)
  const tokens = z
    .object({ access_token: z.string().min(1), refresh_token: z.string().optional() })
    .parse(await readJsonLimited(response, 16000))
  if (tokens.refresh_token)
    await db(env)
      .prepare(
        'UPDATE sheets_connections SET token_cipher=?,updated_at=? WHERE tenant_id=? AND user_id=? AND token_cipher=?',
      )
      .bind(
        await seal(env, grantAad(auth), { refresh_token: tokens.refresh_token }),
        Date.now(),
        auth.tenantId,
        auth.userId,
        grant.token_cipher,
      )
      .run()
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchGet`)
  url.searchParams.append('ranges', "'facts'!A1:C42")
  url.searchParams.append('ranges', "'faqs'!A1:G202")
  url.searchParams.set('valueRenderOption', 'FORMULA')
  url.searchParams.set('majorDimension', 'ROWS')
  const data = await fetch(url, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  })
  if (!data.ok)
    fail(
      data.status === 401
        ? 'sheets_reconnect_required'
        : data.status === 404
          ? 'sheets_not_found'
          : 'sheets_read_failed',
      409,
    )
  const result = z
    .object({ valueRanges: z.array(z.object({ values: Values.optional() })).length(2) })
    .parse(await readJsonLimited(data, 256000))
  return parseSheetTables(result.valueRanges[0].values ?? [], result.valueRanges[1].values ?? [])
}
const Source = z.object({ url: z.string(), checkedAt: z.number() }).strict()
const Preview = z
  .object({
    previewId: z.uuid(),
    expectedConfigRevision: z.number().int().positive(),
    expiresAt: z.number(),
    facts: FactsSchema,
    faqs: z.array(FaqSchema).min(1).max(200),
    beforeFacts: FactsSchema,
    beforeFaqs: z.array(FaqSchema).max(200),
    missingFacts: z.array(z.string()).max(40),
    changes: z.object({ facts: z.array(z.string()), faqs: z.array(z.string()) }),
    sourceUrl: z.string(),
    published: z.literal(false),
  })
  .strict()
interface ImportRow {
  source_cipher: string | null
  preview_cipher: string | null
  preview_id: string | null
  preview_user_id: string | null
  preview_expires_at: number | null
  revision: number
}
export async function sheetSource(env: ManagedEnv, auth: Auth, propertyId: string) {
  await property(env, auth.tenantId, propertyId)
  const row = await db(env)
    .prepare('SELECT source_cipher FROM property_imports WHERE tenant_id=? AND property_id=?')
    .bind(auth.tenantId, propertyId)
    .first<ImportRow>()
  return row?.source_cipher
    ? Source.parse(await open(env, importAad(auth, propertyId, 'source'), row.source_cipher))
    : null
}
export async function stageSheetImport(
  env: ManagedEnv,
  auth: Auth,
  propertyId: string,
  raw: unknown,
): Promise<ImportPreviewDto> {
  requireRole(auth, ['owner'])
  const { url } = z
      .object({ url: z.string().max(1000) })
      .strict()
      .parse(raw),
    id = sheetId(url),
    p = await property(env, auth.tenantId, propertyId)
  if (!(await quota(env, auth.tenantId, 'sheets_import', 30))) fail('rate_limited', 429)
  const [incoming, currentFaq, factRow] = await Promise.all([
    readTables(env, auth, id),
    faqs(env, p),
    db(env)
      .prepare('SELECT facts_cipher FROM property_versions WHERE tenant_id=? AND property_id=? AND revision=?')
      .bind(auth.tenantId, p.id, p.facts_revision)
      .first<{ facts_cipher: string }>(),
  ])
  const oldFacts = factRow
    ? FactsSchema.parse(await open(env, `facts:${auth.tenantId}:${p.id}:${p.facts_revision}`, factRow.facts_cipher))
    : {}
  const newFacts = FactsSchema.parse({ ...oldFacts, ...incoming.facts }),
    map = new Map(currentFaq.map(f => [f.id, f])),
    changed: string[] = []
  for (const item of incoming.faqs) {
    const old = map.get(item.id)
    if (
      old &&
      old.language === item.language &&
      old.category === item.category &&
      old.template === item.template &&
      JSON.stringify(old.patterns) === JSON.stringify(item.patterns)
    )
      continue
    changed.push(item.id)
    map.set(item.id, item)
  }
  const preview = Preview.parse({
    previewId: crypto.randomUUID(),
    expectedConfigRevision: p.config_revision,
    expiresAt: Date.now() + 86400000,
    facts: newFacts,
    faqs: [...map.values()],
    beforeFacts: oldFacts,
    beforeFaqs: currentFaq,
    missingFacts: [
      ...new Set(
        [...map.values()]
          .flatMap(f => [...f.template.matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g)].map(m => m[1]))
          .filter(key => !newFacts[key]),
      ),
    ],
    changes: { facts: Object.keys(incoming.facts).filter(k => oldFacts[k] !== newFacts[k]), faqs: changed },
    sourceUrl: `https://docs.google.com/spreadsheets/d/${id}/edit`,
    published: false,
  })
  if (!Object.keys(preview.facts).length) fail('sheets_facts_required', 409)
  await db(env).batch([
    db(env)
      .prepare(
        'INSERT INTO property_imports(tenant_id,property_id,preview_cipher,preview_id,preview_user_id,preview_expires_at) VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,property_id) DO UPDATE SET preview_cipher=excluded.preview_cipher,preview_id=excluded.preview_id,preview_user_id=excluded.preview_user_id,preview_expires_at=excluded.preview_expires_at,revision=revision+1',
      )
      .bind(
        auth.tenantId,
        p.id,
        await seal(env, importAad(auth, p.id, 'preview'), preview),
        preview.previewId,
        auth.userId,
        preview.expiresAt,
      ),
    auditStatement(env, {
      tenantId: auth.tenantId,
      propertyId: p.id,
      event: 'sheets_import_staged',
      actorId: auth.userId,
      result: 'not_published',
      configRevision: p.config_revision,
    }),
  ])
  return preview
}
function versionStatement(env: ManagedEnv, p: Property) {
  return db(env)
    .prepare('INSERT INTO config_versions(tenant_id,property_id,revision,created_at) VALUES(?,?,?,?)')
    .bind(p.tenant_id, p.id, p.config_revision + 1, Date.now())
}
export async function publishSheetImport(env: ManagedEnv, auth: Auth, propertyId: string, raw: unknown) {
  requireRole(auth, ['owner'])
  const { previewId } = z
      .object({ previewId: z.uuid(), confirmed: z.literal(true) })
      .strict()
      .parse(raw),
    p = await property(env, auth.tenantId, propertyId)
  const row = await db(env)
    .prepare('SELECT * FROM property_imports WHERE tenant_id=? AND property_id=?')
    .bind(auth.tenantId, p.id)
    .first<ImportRow>()
  if (
    !row?.preview_cipher ||
    row.preview_id !== previewId ||
    row.preview_user_id !== auth.userId ||
    !row.preview_expires_at ||
    row.preview_expires_at < Date.now()
  )
    fail('import_preview_expired', 409)
  const v = Preview.parse(await open(env, importAad(auth, p.id, 'preview'), row.preview_cipher))
  if (p.config_revision !== v.expectedConfigRevision) fail('version_conflict', 409)
  const factsRevision = p.facts_revision + 1,
    faqRevision = p.faq_revision + 1,
    now = Date.now()
  // Revision reservation plus unique immutable versions makes concurrent approval fail
  // atomically; no partial facts/FAQ update and no silent overwrite after manual edits.
  if (!v.changes.facts.length && !v.changes.faqs.length) {
    await db(env).batch([
      db(env)
        .prepare('DELETE FROM property_import_commits WHERE tenant_id=? AND property_id=?')
        .bind(auth.tenantId, p.id),
      db(env)
        .prepare('INSERT INTO property_import_commits(tenant_id,property_id,preview_id,user_id) VALUES(?,?,?,?)')
        .bind(auth.tenantId, p.id, previewId, auth.userId),
      db(env)
        .prepare(
          'UPDATE property_imports SET source_cipher=?,preview_cipher=NULL,preview_id=NULL,preview_user_id=NULL,preview_expires_at=NULL,revision=revision+1 WHERE tenant_id=? AND property_id=?',
        )
        .bind(
          await seal(env, importAad(auth, p.id, 'source'), { url: v.sourceUrl, checkedAt: now }),
          auth.tenantId,
          p.id,
        ),
      auditStatement(env, {
        tenantId: auth.tenantId,
        propertyId: p.id,
        event: 'sheets_import_unchanged',
        actorId: auth.userId,
        result: 'no_changes',
        configRevision: p.config_revision,
      }),
    ])
    return { published: true, configRevision: p.config_revision }
  }
  await db(env).batch([
    db(env)
      .prepare('DELETE FROM property_import_commits WHERE tenant_id=? AND property_id=?')
      .bind(auth.tenantId, p.id),
    db(env)
      .prepare('INSERT INTO property_import_commits(tenant_id,property_id,preview_id,user_id) VALUES(?,?,?,?)')
      .bind(auth.tenantId, p.id, previewId, auth.userId),
    versionStatement(env, p),
    db(env)
      .prepare(
        'INSERT INTO property_versions(tenant_id,property_id,revision,facts_cipher,approved_by,created_at) VALUES(?,?,?,?,?,?)',
      )
      .bind(
        auth.tenantId,
        p.id,
        factsRevision,
        await seal(env, `facts:${auth.tenantId}:${p.id}:${factsRevision}`, v.facts),
        auth.userId,
        now,
      ),
    ...v.faqs.map(f =>
      db(env)
        .prepare(
          'INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at,translations_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .bind(
          auth.tenantId,
          p.id,
          faqRevision,
          f.id,
          f.language,
          f.category,
          JSON.stringify(f.patterns),
          f.template,
          f.autoSendOk ? 1 : 0,
          auth.userId,
          now,
          f.reviewedTranslations ? JSON.stringify(f.reviewedTranslations) : null,
        ),
    ),
    db(env)
      .prepare(
        'UPDATE properties SET facts_revision=?,facts_confirmed=1,faq_revision=?,config_revision=config_revision+1 WHERE tenant_id=? AND id=?',
      )
      .bind(factsRevision, faqRevision, auth.tenantId, p.id),
    db(env)
      .prepare(
        'UPDATE property_imports SET source_cipher=?,preview_cipher=NULL,preview_id=NULL,preview_user_id=NULL,preview_expires_at=NULL,revision=revision+1 WHERE tenant_id=? AND property_id=?',
      )
      .bind(
        await seal(env, importAad(auth, p.id, 'source'), { url: v.sourceUrl, checkedAt: now }),
        auth.tenantId,
        p.id,
      ),
    auditStatement(env, {
      tenantId: auth.tenantId,
      propertyId: p.id,
      event: 'sheets_import_published',
      actorId: auth.userId,
      result: 'confirmed',
      factsRevision,
      faqRevision,
      configRevision: p.config_revision + 1,
    }),
  ])
  return { published: true, configRevision: p.config_revision + 1 }
}
