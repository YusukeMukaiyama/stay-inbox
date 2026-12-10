import { z } from 'zod'
import { storedQuestionAnnotationKind } from './question-annotations'
import { readJsonLimited } from '../http'
import { db, auditStatement, requireRole } from './db'
import { open, seal, hash, inboxAad } from './crypto'
import { betaEnabled } from './beta-mailbox'
import { isOperator, requireOperator } from './assisted-setup'
import { requireAllowedUser } from './access'
import { inboxInquiryBrief } from './inquiry-brief'
import { faqCategoryLookup } from './review-focus'
import { ContentSchema, fail, ManagedError, type Auth, type Inbox, type ManagedEnv } from './types'
import type { UatSheetDto } from './ui-contracts'

// This grant can only access files this app creates, independently of Gmail and
// the existing readonly FAQ import grant. Never accept a destination URL from a caller.
export const UAT_SHEET_SCOPE = 'https://www.googleapis.com/auth/drive.file'
export const UAT_HEADERS = [
  '案件ID',
  '受信日時（日本時間）',
  '物件',
  '緊急度',
  '問い合わせの要点',
  '判定',
  '返信案',
  '確認すること',
  '対応状況',
  '対応日時（日本時間）',
  '判定理由',
  '更新日時（日本時間）',
  'アプリで確認',
]
const MAX_ITEMS = 1000,
  SLICE = 25,
  INTERVAL = 5 * 60000
interface ExportRow {
  tenant_id: string
  user_id: string
  token_cipher: string | null
  spreadsheet_id: string | null
  started_at: number
  ends_at: number
  enabled: number
  last_synced_at: number | null
  last_error: string | null
}
const aad = (r: Pick<ExportRow, 'tenant_id' | 'user_id'>) => `uat-sheet:${r.tenant_id}:${r.user_id}`
export const uatSheetCoordinator = (env: ManagedEnv, tenantId: string) =>
  env.MAILBOX.getByName('uat-sheets:' + tenantId, { locationHint: 'apac-ne' })
const saved = (env: ManagedEnv, tenantId: string) =>
  db(env).prepare('SELECT * FROM uat_sheet_exports WHERE tenant_id=?').bind(tenantId).first<ExportRow>()
const sheetUrl = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`
const jst = (at: number | null) =>
  at === null ? '' : new Date(at + 9 * 3600000).toISOString().slice(0, 19).replace('T', ' ')
export async function requireUatSheetAccess(env: ManagedEnv, auth: Auth) {
  requireRole(auth, ['owner'])
  await requireOperator(env, auth)
  if (!betaEnabled(env)) fail('uat_sheet_unavailable', 409)
  if (env.KEY_ROTATION_ENABLED === 'true') fail('uat_sheet_rotation_paused', 409)
}
export async function uatSheetStatus(env: ManagedEnv, auth: Auth): Promise<UatSheetDto> {
  await requireUatSheetAccess(env, auth)
  const row = await saved(env, auth.tenantId)
  return {
    connected: !!row?.token_cipher,
    active:
      !!row?.enabled && !!row.token_cipher && row.ends_at > Date.now() && row.last_error !== 'uat_sheet_create_unknown',
    url: row?.spreadsheet_id ? sheetUrl(row.spreadsheet_id) : null,
    startedAt: row?.started_at ?? null,
    endsAt: row?.ends_at ?? null,
    lastSyncedAt: row?.last_synced_at ?? null,
    lastError: row?.last_error ?? null,
  }
}
// Caller holds the tenant's UAT coordinator mutex and has rechecked its session.
export async function saveUatSheetGrant(env: ManagedEnv, auth: Auth, refresh: string) {
  await requireUatSheetAccess(env, auth)
  z.string().min(1).max(16000).parse(refresh)
  const prior = await saved(env, auth.tenantId),
    now = Date.now()
  const continuing = prior?.user_id === auth.userId && prior.ends_at > now && !!prior.spreadsheet_id
  if (!continuing) await db(env).prepare('DELETE FROM uat_sheet_exports WHERE tenant_id=?').bind(auth.tenantId).run()
  await db(env).batch([
    db(env)
      .prepare(
        `INSERT INTO uat_sheet_exports(tenant_id,user_id,token_cipher,started_at,ends_at)
      VALUES(?,?,?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET token_cipher=excluded.token_cipher,enabled=1,last_error=NULL`,
      )
      .bind(
        auth.tenantId,
        auth.userId,
        await seal(env, aad({ tenant_id: auth.tenantId, user_id: auth.userId }), { refresh_token: refresh }),
        now,
        now + 30 * 86400000,
      ),
    auditStatement(env, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      event: 'uat_sheet_connected',
      result: 'thirty_day_export',
    }),
  ])
}
export async function stopUatSheet(env: ManagedEnv, auth: Auth) {
  requireRole(auth, ['owner'])
  await requireOperator(env, auth)
  await db(env).batch([
    db(env)
      .prepare('UPDATE uat_sheet_exports SET enabled=0,token_cipher=NULL,last_error=NULL WHERE tenant_id=?')
      .bind(auth.tenantId),
    auditStatement(env, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      event: 'uat_sheet_stopped',
      result: 'token_deleted',
    }),
  ])
}
async function admitted(env: ManagedEnv, row: ExportRow) {
  if (!row.enabled || !row.token_cipher || row.ends_at <= Date.now()) return false
  if (!betaEnabled(env) || env.KEY_ROTATION_ENABLED === 'true') return false
  const membership = await db(env)
    .prepare(
      `SELECT 1 FROM memberships m JOIN tenants t ON t.id=m.tenant_id
    WHERE m.tenant_id=? AND m.user_id=? AND m.role='owner' AND t.status='active'`,
    )
    .bind(row.tenant_id, row.user_id)
    .first()
  if (!membership || !(await isOperator(env, row.user_id))) return false
  try {
    await requireAllowedUser(env, row.user_id)
  } catch {
    return false
  }
  return true
}
async function accessToken(env: ManagedEnv, row: ExportRow) {
  const token = z.object({ refresh_token: z.string() }).parse(await open(env, aad(row), row.token_cipher!))
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
    }),
  })
  if (!r.ok)
    fail(
      r.status === 400 || r.status === 401 ? 'uat_sheet_reconnect_required' : 'uat_sheet_temporarily_unavailable',
      409,
    )
  const next = z
    .object({ access_token: z.string().min(1), refresh_token: z.string().optional() })
    .parse(await readJsonLimited(r, 16000))
  if (next.refresh_token)
    await db(env)
      .prepare('UPDATE uat_sheet_exports SET token_cipher=? WHERE tenant_id=? AND token_cipher=?')
      .bind(await seal(env, aad(row), { refresh_token: next.refresh_token }), row.tenant_id, row.token_cipher)
      .run()
  return next.access_token
}
async function google(token: string, path: string, body?: unknown) {
  const response = await fetch('https://sheets.googleapis.com/v4/spreadsheets' + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
    headers: {
      authorization: 'Bearer ' + token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) fail(response.status === 401 ? 'uat_sheet_reconnect_required' : 'uat_sheet_write_failed', 409)
  return readJsonLimited(response, 128000)
}
async function createSheet(env: ManagedEnv, row: ExportRow, token: string): Promise<string> {
  // A lost create response must never cause an automatic stream of duplicate files.
  if (row.last_error === 'uat_sheet_create_unknown') fail('uat_sheet_create_unknown', 409)
  await db(env)
    .prepare("UPDATE uat_sheet_exports SET last_error='uat_sheet_create_unknown' WHERE tenant_id=?")
    .bind(row.tenant_id)
    .run()
  const result = z.object({ spreadsheetId: z.string().regex(/^[A-Za-z0-9_-]{20,150}$/) }).parse(
    await google(token, '', {
      properties: {
        title: 'Stay Inbox UAT確認 ' + jst(row.started_at).slice(0, 10),
        locale: 'ja_JP',
        timeZone: 'Asia/Tokyo',
      },
      sheets: [
        {
          properties: {
            sheetId: 0,
            title: 'UAT',
            gridProperties: { rowCount: MAX_ITEMS + 1, columnCount: 14, frozenRowCount: 1 },
          },
          basicFilter: {
            range: {
              sheetId: 0,
              startRowIndex: 0,
              endRowIndex: MAX_ITEMS + 1,
              startColumnIndex: 0,
              endColumnIndex: 14,
            },
          },
          data: [
            {
              startRow: 0,
              startColumn: 0,
              rowData: [
                {
                  values: [...UAT_HEADERS, 'メモ（自由記入）'].map(label => ({
                    userEnteredValue: { stringValue: label },
                    userEnteredFormat: {
                      backgroundColor: { red: 0.12, green: 0.18, blue: 0.31 },
                      textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } },
                      wrapStrategy: 'WRAP',
                    },
                  })),
                },
              ],
            },
          ],
        },
      ],
    }),
  )
  await db(env)
    .prepare('UPDATE uat_sheet_exports SET spreadsheet_id=?,last_error=NULL WHERE tenant_id=?')
    .bind(result.spreadsheetId, row.tenant_id)
    .run()
  return result.spreadsheetId
}
type Inquiry = Inbox & { property_name: string | null; handled_at: number | null; synced_digest: string | null }
async function exportValues(env: ManagedEnv, item: Inquiry) {
  const content = ContentSchema.parse(await open(env, inboxAad(item), item.content_cipher!))
  const brief = await inboxInquiryBrief(
    item,
    faqCategoryLookup(env, item.tenant_id),
    content,
    3,
    await storedQuestionAnnotationKind(env, item, content),
  )
  return [
    item.id,
    jst(content.internalDate || item.created_at),
    item.property_name ?? '物件未確定',
    item.urgent ? '至急' : '通常',
    brief?.questions.join('\n') || '問い合わせはアプリで確認',
    item.status === 'review' ? '要確認' : content.draft ? '返信案あり' : '返信案なし',
    content.draft,
    brief
      ? [...brief.decisions, ...brief.unanswered].join('\n')
      : item.status === 'review'
        ? 'アプリで確認が必要です'
        : '',
    item.status === 'closed'
      ? item.reason === 'host_reply_confirmed'
        ? '対応済み（ホスト返信を自動検知）'
        : '対応済み（人が記録）'
      : item.status === 'sent'
        ? '送信済み'
        : item.status === 'send_unknown'
          ? '送信結果不明'
          : '未対応',
    jst(item.handled_at),
    item.reason,
    jst(Date.now()),
    env.APP_ORIGIN + '/?inbox=' + item.id,
  ]
}
// Fixed-cell updates under one tenant coordinator. After an ambiguous write, reading
// the ID column again finds the same row, so retries cannot append a second inquiry.
async function sync(env: ManagedEnv, row: ExportRow) {
  const rows = await db(env)
    .prepare(
      `SELECT i.*,p.name AS property_name,m.handled_at,s.digest AS synced_digest FROM inbox i
    LEFT JOIN properties p ON p.tenant_id=i.tenant_id AND p.id=i.property_id
    LEFT JOIN inbox_metrics m ON m.tenant_id=i.tenant_id AND m.inbox_id=i.id
    LEFT JOIN uat_sheet_items s ON s.tenant_id=i.tenant_id AND s.inbox_id=i.id
    WHERE i.tenant_id=? AND i.created_at>=? AND i.expires_at>? ORDER BY i.created_at,i.id LIMIT ?`,
    )
    .bind(row.tenant_id, row.started_at, Date.now(), MAX_ITEMS + 1)
    .all<Inquiry>()
  if (rows.results.length > MAX_ITEMS) fail('uat_sheet_capacity_reached', 409)
  const changed: { id: string; digest: string; values: string[] }[] = []
  let more = false
  for (const item of rows.results) {
    const digest = await hash(
      JSON.stringify([item.content_cipher, item.property_name, item.status, item.reason, item.urgent, item.handled_at]),
    )
    if (digest === item.synced_digest || !item.content_cipher) continue
    if (changed.length === SLICE) {
      more = true
      break
    }
    changed.push({ id: item.id, digest, values: await exportValues(env, item) })
  }
  const removed = await db(env)
    .prepare(
      `SELECT s.inbox_id FROM uat_sheet_items s WHERE s.tenant_id=? AND s.digest!='deleted'
    AND NOT EXISTS(SELECT 1 FROM inbox i WHERE i.tenant_id=s.tenant_id AND i.id=s.inbox_id AND i.expires_at>? AND i.content_cipher IS NOT NULL) LIMIT ?`,
    )
    .bind(row.tenant_id, Date.now(), SLICE)
    .all<{ inbox_id: string }>()
  for (const item of removed.results)
    changed.push({
      id: item.inbox_id,
      digest: 'deleted',
      values: [item.inbox_id, '', '', '', '', '', '', '', 'アプリから削除済み', '', '', jst(Date.now()), ''],
    })
  if (changed.length || !row.spreadsheet_id) {
    const token = await accessToken(env, row)
    if (!(await admitted(env, row))) return null
    const id = row.spreadsheet_id ?? (await createSheet(env, row, token))
    if (changed.length) {
      const column =
        z
          .object({
            values: z
              .array(z.array(z.string()).max(1))
              .max(MAX_ITEMS + 1)
              .optional(),
          })
          .parse(
            await google(
              token,
              '/' + id + '/values/' + encodeURIComponent("'UAT'!A1:A1001") + '?valueRenderOption=FORMULA',
            ),
          ).values ?? []
      if (column[0]?.[0] !== UAT_HEADERS[0]) fail('uat_sheet_layout_changed', 409)
      const indexes = new Map<string, number>()
      for (let n = 1; n < column.length; n++) {
        const key = column[n][0]
        if (!key) continue
        if (!z.uuid().safeParse(key).success || indexes.has(key)) fail('uat_sheet_layout_changed', 409)
        indexes.set(key, n + 1)
      }
      let last = column.length
      const data = changed.map(item => {
        const at = indexes.get(item.id) ?? ++last
        if (at > MAX_ITEMS + 1) fail('uat_sheet_capacity_reached', 409)
        return { range: `'UAT'!A${at}:M${at}`, values: [item.values], majorDimension: 'ROWS' }
      })
      if (!(await admitted(env, row))) return null
      await google(token, '/' + id + '/values:batchUpdate', { valueInputOption: 'RAW', data })
      await db(env).batch(
        changed.map(item =>
          db(env)
            .prepare(
              `INSERT INTO uat_sheet_items(tenant_id,inbox_id,digest) VALUES(?,?,?)
        ON CONFLICT(tenant_id,inbox_id) DO UPDATE SET digest=excluded.digest`,
            )
            .bind(row.tenant_id, item.id, item.digest),
        ),
      )
    }
  }
  await db(env)
    .prepare('UPDATE uat_sheet_exports SET last_synced_at=?,last_error=NULL WHERE tenant_id=?')
    .bind(Date.now(), row.tenant_id)
    .run()
  return Date.now() + (more || removed.results.length === SLICE ? 1000 : INTERVAL)
}
export async function syncUatSheet(env: ManagedEnv, tenantId: string): Promise<number | null> {
  const row = await saved(env, tenantId)
  if (!row) return null
  if (row.ends_at <= Date.now()) {
    await db(env)
      .prepare(
        "UPDATE uat_sheet_exports SET enabled=0,token_cipher=NULL,last_error='uat_sheet_ended' WHERE tenant_id=?",
      )
      .bind(tenantId)
      .run()
    return null
  }
  if (!row.spreadsheet_id && row.last_error === 'uat_sheet_create_unknown') return null
  try {
    if (!(await admitted(env, row))) return row.enabled && row.token_cipher ? Date.now() + INTERVAL : null
    return await sync(env, row)
  } catch (error) {
    const current = await saved(env, tenantId)
    const code =
      !current?.spreadsheet_id && current?.last_error === 'uat_sheet_create_unknown'
        ? 'uat_sheet_create_unknown'
        : error instanceof ManagedError
          ? error.code
          : 'uat_sheet_temporarily_unavailable'
    await db(env).prepare('UPDATE uat_sheet_exports SET last_error=? WHERE tenant_id=?').bind(code, tenantId).run()
    return Date.now() + INTERVAL
  }
}
