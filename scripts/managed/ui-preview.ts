import { inboxWork } from '../../src/managed/inbox-work'
import type { InboxDto } from '../../src/managed/ui-contracts'
import { createServer } from 'node:http'
import { UI, UI_STYLE, UI_SCRIPT } from '../../src/managed/ui'
import { parseFaqCsv } from '../../src/managed/csv'
import { renderApproved } from '../../src/managed/safety'
import { hash } from '../../src/managed/crypto'
import { EvaluationInput, validateEvaluationInput } from '../../src/managed/inbox-evaluation'
import { ManagedError } from '../../src/managed/types'
import { countEvaluationQuality } from '../../src/managed/evaluation-summary'
import type { InboxEvaluationDto, EvaluationSummaryDto } from '../../src/managed/ui-contracts'

// Standalone synthetic UI demo. No Worker binding, OAuth, real data, or network client is imported.
const property = {
  id: '66666666-6666-4666-8666-666666666666',
  tenant_id: 'demo',
  name: '海辺のゲストハウス（デモ）',
  mode: 'draft_only',
  config_revision: 1,
  facts_revision: 1,
  faq_revision: 1,
  facts_confirmed: 1,
}
const facts = {
  wifi_ssid: 'Synthetic Guest',
  wifi_password: 'synthetic-demo-only',
  checkin_time: '16:00',
  checkout_time: '10:00',
  parking_address: 'デモ駐車場A',
  house_rules: '室内禁煙',
}
let faqs = [
  {
    id: 'wifi_ja',
    language: 'ja',
    category: 'wifi',
    patterns: ['Wi-Fiのパスワードを教えてください'],
    template: 'Wi-Fi名: {{wifi_ssid}}\nパスワード: {{wifi_password}}',
    autoSendOk: false,
  },
]
const properties = [property]
const inbox = [
  {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    propertyId: property.id,
    status: 'review',
    reason: 'danger_tripwire',
    urgent: true,
    createdAt: Date.now(),
    content: { subject: '鍵をなくしました', body: '鍵をなくしました。今夜入れません。', draft: '' },
  },
  {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    propertyId: property.id,
    status: 'review',
    reason: 'semantic_risk_or_uncertainty',
    urgent: false,
    createdAt: Date.now() - 500,
    content: { subject: '駐車場について', body: '駐車場はありますか？到着が夜遅くなりそうです。', draft: '' },
    focus: { topic: '駐車場についての問い合わせ', checks: ['日時・予約変更の判断が必要'] },
  },
  {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    propertyId: property.id,
    status: 'draft_only',
    reason: 'draft_only',
    urgent: false,
    createdAt: Date.now() - 1000,
    content: {
      subject: 'Wi-Fiの案内',
      body: 'Wi-Fiのパスワードを教えてください。',
      draft: 'Wi-Fi名: Synthetic Guest\nパスワード: synthetic-demo-only',
    },
    focus: { topic: 'Wi-Fiについての問い合わせ', checks: [] },
  },
]
const originalDrafts = new Map(inbox.map(i => [i.id, i.content.draft]))
const evaluations = new Map<
  string,
  NonNullable<InboxEvaluationDto['saved']> & { sourceKey: string; revision: number }
>()
async function evaluation(id: string): Promise<InboxEvaluationDto | null> {
  const item = inbox.find(i => i.id === id)
  if (!item) return null
  const sourceKey = await hash(
    JSON.stringify([
      id,
      item.content.body,
      originalDrafts.get(id),
      property.config_revision,
      property.facts_revision,
      property.faq_revision,
    ]),
  )
  const saved = evaluations.get(id)
  return {
    sourceKey,
    revision: saved?.revision ?? 0,
    propertyId: property.id,
    faqRevision: property.faq_revision,
    judgmentVersionsMatch: true,
    preparedDraft: originalDrafts.get(id) ?? null,
    faqs: faqs.flatMap(f => {
      const preview = renderApproved(f.template, facts)
      return preview ? [{ faqId: f.id, language: f.language as 'en' | 'ja', label: f.patterns[0], preview }] : []
    }),
    saved: saved
      ? {
          label: saved.label,
          expectedFaqId: saved.expectedFaqId,
          draftQuality: saved.draftQuality,
          evaluatedAt: saved.evaluatedAt,
          reviewSeconds: saved.reviewSeconds,
          replyUsage: saved.replyUsage,
          stale: saved.sourceKey !== sourceKey,
        }
      : null,
  }
}
async function summary(): Promise<EvaluationSummaryDto> {
  const out: EvaluationSummaryDto = {
    days: 30,
    since: Date.now() - 30 * 86400000,
    sampleLimit: 50,
    retained: inbox.length,
    labeled: evaluations.size,
    inspected: evaluations.size,
    truncated: false,
    excluded: { stale: 0, versionsChanged: 0, unmeasured: 0, unreadable: 0 },
    labels: { faq_answerable: 0, faq_missing: 0, human_required: 0, not_question: 0, unknown: 0 },
    faqDrafts: { eligible: 0, correct: 0, incorrect: 0, none: 0, unrated: 0 },
    nonFaqWithDraft: 0,
    reviewEffort: { sample: 0, medianSeconds: null, measurement: 'self_report' },
    usage: {
      sample: 0,
      use: { unrecorded: 0, unchanged: 0, edited: 0, not_used: 0 },
      airbnbReply: { unrecorded: 0, not_replied: 0, replied: 0 },
      measurement: 'self_report',
    },
  }
  const seconds: number[] = []
  for (const id of evaluations.keys()) {
    const data = await evaluation(id),
      saved = data?.saved
    if (!data || !saved) continue
    if (saved.stale) {
      out.excluded.stale++
      continue
    }
    if (saved.reviewSeconds != null) seconds.push(saved.reviewSeconds)
    out.usage!.sample++
    out.usage!.use[saved.replyUsage?.use ?? 'unrecorded']++
    out.usage!.airbnbReply[saved.replyUsage?.airbnbReply ?? 'unrecorded']++
    if (data.preparedDraft === null) {
      out.excluded.unmeasured++
      continue
    }
    countEvaluationQuality(out, saved.label, saved.draftQuality, data.preparedDraft)
  }
  seconds.sort((a, b) => a - b)
  out.reviewEffort!.sample = seconds.length
  if (seconds.length)
    out.reviewEffort!.medianSeconds = Math.round(
      (seconds[Math.floor((seconds.length - 1) / 2)] + seconds[Math.floor(seconds.length / 2)]) / 2,
    )
  return out
}
createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
    method = req.method ?? 'GET'
  const json = (value: unknown, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }
  try {
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(UI.replace('民泊の問い合わせを、安心して任せる。', 'ローカルデモ · 合成データのみ · 送信なし'))
      return
    }
    if (path === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' })
      res.end(UI_SCRIPT)
      return
    }
    if (path === '/app.css') {
      res.writeHead(200, { 'content-type': 'text/css' })
      res.end(UI_STYLE)
      return
    }
    let value: Record<string, any> = {}
    if (method !== 'GET') {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 160000) throw new Error('too_large')
      }
      value = JSON.parse(body || '{}')
    }
    if (path === '/api/me')
      return json({
        tenantId: 'demo',
        userId: 'demo-owner',
        role: 'owner',
        csrf: 'synthetic',
        organizations: [{ id: 'demo', name: 'デモ組織', role: 'owner' }],
        sendEnabled: false,
        autoReleased: false,
      })
    if (path === '/api/live-review')
      return json({
        enabled: false,
        active: false,
        lineEnabled: false,
        after: null,
        before: null,
        limits: { reads: 0, jev: 0, line: 0 },
        usage: { reads: 0, jev: 0, line: 0 },
        notifications: { pending: 0, accepted: 0, failed: 0 },
      })
    if (path === '/api/operations')
      return json({
        connections: { active: 1, degraded: 0, reconnectRequired: 0, watchExpiring: 0, syncStale: 0 },
        inbox: { urgentReviews: 1, sendUnknown: 0, oldestUnresolvedAt: Date.now() },
        usage: [],
      })
    if (path === '/api/properties') {
      if (method === 'POST')
        properties.push({
          ...property,
          id: crypto.randomUUID(),
          name: value.name,
          faq_revision: 0,
          facts_revision: 0,
          facts_confirmed: 0,
        })
      return json(properties)
    }
    if (path.endsWith('/facts')) {
      if (method === 'PUT') {
        Object.assign(facts, value.facts)
        property.config_revision++
        property.facts_revision++
      }
      return json({ facts, revision: property.facts_revision, confirmed: true })
    }
    if (path.endsWith('/faqs')) {
      if (method === 'PUT') {
        faqs = value.faqs
        property.config_revision++
        property.faq_revision++
      }
      return json({ faqs, revision: property.faq_revision })
    }
    if (path === '/api/import/csv') return json({ faqs: parseFaqCsv(value.csv), published: false })
    if (path.endsWith('/mode')) return json({ error: 'send_release_closed' }, 409)
    if (path === '/api/inbox') {
      const query = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams,
        filter = query.get('filter') ?? 'all',
        paged = query.get('page') === '1'
      const rows = inbox
        .map(row => ({ ...row, suggestedListingId: null, work: inboxWork(row as InboxDto) }))
        .filter(row =>
          filter === 'records'
            ? ['record', 'done'].includes(row.work.kind)
            : !['record', 'done'].includes(row.work.kind) &&
              (filter !== 'drafts' || !!row.content.draft) &&
              (filter !== 'review' || row.status === 'review'),
        )
      if (paged && filter !== 'records')
        rows.sort(
          (a, b) => Number(b.urgent) - Number(a.urgent) || b.createdAt - a.createdAt || b.id.localeCompare(a.id),
        )
      return json(paged ? { items: rows, next: null, scope: 'page' } : rows)
    }
    if (path === '/api/evaluation-summary' && method === 'GET') return json(await summary())
    if (/^\/api\/inbox\/[^/]+\/conversation$/.test(path) && method === 'GET')
      return json({ entries: [], truncated: false, unreadable: 0 })
    const evaluationPath = path.match(/^\/api\/inbox\/([^/]+)\/evaluation$/)
    if (evaluationPath) {
      const data = await evaluation(evaluationPath[1])
      if (!data) return json({ error: 'inbox_not_found' }, 404)
      if (method === 'GET') return json(data)
      if (method === 'PUT') {
        const input = EvaluationInput.parse(value)
        validateEvaluationInput(data, input)
        evaluations.set(evaluationPath[1], {
          sourceKey: data.sourceKey,
          revision: data.revision + 1,
          label: input.label,
          expectedFaqId: input.expectedFaqId,
          draftQuality: input.draftQuality,
          evaluatedAt: Date.now(),
          reviewSeconds:
            input.reviewSeconds === undefined
              ? data.saved && !data.saved.stale
                ? data.saved.reviewSeconds
                : null
              : input.reviewSeconds,
          replyUsage: input.replyUsage
            ? { ...input.replyUsage, measurement: 'self_report' }
            : data.saved && !data.saved.stale
              ? data.saved.replyUsage
              : null,
          stale: false,
        })
        return json({ saved: true })
      }
    }
    const templatePath = path.match(/^\/api\/inbox\/([^/]+)\/templates$/)
    if (templatePath) {
      const item = inbox.find(i => i.id === templatePath[1])
      if (!item || item.urgent) return json({ error: 'template_review_required' }, 409)
      const templates = faqs.flatMap(f => {
        const preview = renderApproved(f.template, facts)
        return preview ? [{ faqId: f.id, language: f.language, label: f.patterns[0], preview }] : []
      })
      if (method === 'GET')
        return json({
          propertyId: property.id,
          configRevision: property.config_revision,
          factsRevision: property.facts_revision,
          faqRevision: property.faq_revision,
          humanReviewRequired: true,
          templates,
        })
      if (method === 'POST') {
        if (value.expectedConfigRevision !== property.config_revision) return json({ error: 'version_changed' }, 409)
        const chosen = templates.find(t => t.faqId === value.faqId)
        if (!chosen) return json({ error: 'template_not_available' }, 404)
        item.content.draft = chosen.preview
        item.reason = 'human_template_selected'
        item.status = 'review'
        // As on the Worker: a person's FAQ choice clears the stored judgment and its focus.
        Object.assign(item, { focus: null })
        return json({ updated: true })
      }
    }
    const draftPath = path.match(/^\/api\/inbox\/([^/]+)\/draft$/)
    if (draftPath && method === 'PUT') {
      const item = inbox.find(i => i.id === draftPath[1])
      if (!item || typeof value.body !== 'string' || value.body.length > 4000)
        return json({ error: 'draft_rejected' }, 400)
      item.content.draft = value.body
      item.reason = 'human_draft_saved'
      return json({ updated: true })
    }
    if (path === '/api/connections')
      return json([
        { id: 'demo-connection', email: 'synthetic-host@example.test', status: 'active', lastSyncAt: Date.now() },
      ])
    if (path === '/api/members' && method === 'GET') return json([{ user_id: 'demo-owner', role: 'owner' }])
    if (path === '/api/audit')
      return json([
        {
          created_at: Date.now(),
          event: 'faq_published',
          result: 'approved',
          actor_id: 'demo-owner',
          faq_revision: 1,
          config_revision: 1,
          facts_revision: 1,
          decision_json: null,
        },
      ])
    return json({ error: 'demo_operation_disabled' }, 409)
  } catch (error) {
    return json(
      { error: error instanceof ManagedError ? error.code : 'invalid_demo_input' },
      error instanceof ManagedError ? error.status : 400,
    )
  }
}).listen(8793, '127.0.0.1', () =>
  console.log('Synthetic UI preview: http://127.0.0.1:8793 — no sends, no OAuth, no external APIs'),
)
