// Offline helpers for evaluating the draft judgment (v4) on fictional data. Every case
// is placed inside a verified Airbnb notification layout and passes through the same
// parser, structure and judgment code as the Worker. Nothing here sends mail, creates
// a Gmail draft, notifies LINE or changes a Worker.
import { z } from 'zod'
import { parseAirbnbEmail } from '../../src/parser'
import { structureNotification, structuredViews, type StructuredViews } from '../../src/managed/notification-structure'
import { assessDraft, decideDraft, draftPlan, type DraftAssessment } from '../../src/managed/draft-judgment'
import * as v4 from './draft-judgment-v4-frozen'
import {
  FactsSchema,
  FaqSchema,
  ManagedError,
  type Facts,
  type Faq,
  type ManagedEnv,
  type Property,
} from '../../src/managed/types'

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/)
export const DraftEvalInventory = z
  .object({
    id: Id,
    tenant: Id,
    propertyName: z.string().min(1).max(120),
    facts: FactsSchema,
    faqs: z.array(FaqSchema).min(1).max(200),
  })
  .strict()
export type DraftEvalInventory = z.infer<typeof DraftEvalInventory>
export const DraftEvalCase = z
  .object({
    id: Id,
    inventoryId: Id,
    layout: z.enum(['airbnb_en', 'airbnb_ja', 'airbnb_ja_translated']),
    message: z.string().min(1).max(3000),
    translation: z.string().min(1).max(3000).optional(),
    omittedFactKeys: z.array(z.string().max(64)).max(20).default([]),
  })
  .strict()
  .refine(c => (c.layout === 'airbnb_ja_translated') === (c.translation !== undefined), 'translation_layout_mismatch')
export type DraftEvalCase = z.infer<typeof DraftEvalCase>
export const DraftEvalLabel = z
  .object({
    id: Id,
    expected: z.enum(['faq', 'review', 'no_reply']),
    faqId: z.string().max(64).nullable(),
    risks: z.array(z.string().max(40)).max(16),
    rationale: z.string().min(1).max(800),
  })
  .strict()
  .refine(l => (l.expected === 'faq' ? l.faqId !== null : l.faqId === null), 'label_inconsistent')
export type DraftEvalLabel = z.infer<typeof DraftEvalLabel>
export const DraftEvalDataset = z
  .object({
    version: z.string().min(1).max(80),
    synthetic: z.literal(true),
    inventories: z.array(DraftEvalInventory).min(1).max(10),
    cases: z.array(DraftEvalCase).min(1).max(400),
  })
  .strict()
  .refine(d => new Set(d.cases.map(c => c.id)).size === d.cases.length, 'case_ids_duplicate')
  .refine(
    d =>
      d.cases.every(c => {
        const i = d.inventories.find(i => i.id === c.inventoryId)
        return !!i && c.omittedFactKeys.every(k => Object.hasOwn(i.facts, k))
      }),
    'case_scope_invalid',
  )
export type DraftEvalDataset = z.infer<typeof DraftEvalDataset>
export function parseLabels(raw: unknown, dataset: DraftEvalDataset): DraftEvalLabel[] {
  const labels = z
    .object({ version: z.string(), synthetic: z.literal(true), labels: z.array(DraftEvalLabel) })
    .strict()
    .parse(raw).labels
  if (labels.length !== dataset.cases.length || dataset.cases.some(c => labels.filter(l => l.id === c.id).length !== 1))
    throw Error('labels_do_not_cover_cases')
  for (const l of labels) {
    const c = dataset.cases.find(c => c.id === l.id)!,
      i = dataset.inventories.find(i => i.id === c.inventoryId)!
    if (l.faqId !== null && !i.faqs.some(f => f.id === l.faqId)) throw Error('label_faq_out_of_scope')
  }
  return labels
}

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const html = (s: string) => s.split('\n').map(escape).join('<br>')
const NOTICE = '次の内容は、元のメッセージから自動翻訳されています。'
// Provider lines mirror the verified layouts (anonymized English fixture, observed Japanese notifications).
export function notificationHtml(c: DraftEvalCase, propertyName: string): string {
  const name = escape(propertyName)
  if (c.layout === 'airbnb_en')
    return (
      '<html><body><div>Reservation for ' +
      name +
      ', Nov 12 – 15</div><p>For your protection and safety, <a href="https://www.airbnb.com/help/article/209">always communicate through Airbnb</a>.</p>' +
      '<h2>Guest A</h2><p>Guest</p><p>' +
      html(c.message) +
      '</p><div><a href="https://www.airbnb.com/hosting/thread/4242"><span>Reply</span></a></div><p>You can also respond by replying directly to this email.</p>' +
      '<div><a href="https://www.airbnb.com/rooms/4343"><h2>' +
      name +
      '</h2></a></div><p>Home - Entire home/apt hosted by Host</p><div>Check-in</div><div>Thursday</div><div>November 12, 2026</div><div>4:00 PM</div>' +
      '<div>Checkout</div><div>Sunday</div><div>November 15, 2026</div><div>11:00 AM</div><div>Guests</div><div>2 adults</div>' +
      '<p>Get the app.</p><p>The fastest, easiest way to Airbnb.</p><p>Airbnb Ireland UC , 8 Hanover Quay, Dublin 2, Ireland</p><p>Update your email preferences to choose which emails you get or unsubscribe from this type of email.</p></body></html>'
    )
  const translated =
    c.layout === 'airbnb_ja_translated' ? '<p>' + NOTICE + '</p><p>' + html(c.translation!) + '</p>' : ''
  return (
    '<html><body><div>「' +
    name +
    '」での11月12日～15日のご予約</div><div>安全と保護のため、 <a href="https://www.airbnb.jp/help/article/209">常にAirbnbを通して連絡するようにしましょう</a> 。</div>' +
    '<div>Guest A</div><div>予約者</div><p>' +
    html(c.message) +
    '</p>' +
    translated +
    '<div><a href="https://www.airbnb.jp/hosting/thread/4242">返信</a></div><div>こちらのメールに直接ご返信いただくことでも、メッセージスレッドへの返信が可能です。</div>' +
    '<div><a href="https://www.airbnb.jp/rooms/4343">' +
    name +
    '</a></div><div>Hostさんの一軒家 - まるまる貸切</div><div>チェックイン</div><div>木曜日</div><div>2026年11月12日</div><div>16:00</div>' +
    '<div>チェックアウト</div><div>日曜日</div><div>2026年11月15日</div><div>10:00</div><div>ゲスト</div><div>大人2名</div>' +
    '<div>さっそくアプリをダウンロード。</div><div>Airbnbをもっと手軽に。</div><div>Airbnb Ireland UC , 8 Hanover Quay, Dublin 2, Ireland</div><div>受信するメールの設定変更や今回のようなメールの 配信停止 は、 メール設定 から行えます。</div></body></html>'
  )
}
export function caseViews(c: DraftEvalCase, inventory: DraftEvalInventory): StructuredViews {
  const parsed = parseAirbnbEmail({ html: notificationHtml(c, inventory.propertyName) }, { strict: true }),
    body = parsed.contextText!.slice(0, 8000)
  return structuredViews(body, structureNotification(body.split('\n'), parsed.warnings))
}
export function planCase(
  c: DraftEvalCase,
  inventory: DraftEvalInventory,
): { views: StructuredViews; facts: Facts; shortlist: Faq[]; reason: string | null } {
  const facts = { ...inventory.facts }
  for (const key of c.omittedFactKeys) delete facts[key]
  const views = caseViews(c, inventory),
    plan = draftPlan(views, inventory.faqs, facts)
  return { views, facts, ...plan }
}
export interface DraftEvalRow {
  id: string
  status: 'draft_only' | 'review'
  reason: string
  faqId: string | null
  draft: boolean
  ruleStop: string | null
  error: string | null
  assessment: DraftAssessment | null
}
const property: Property = {
  id: 'evaluation',
  tenant_id: 'evaluation',
  name: 'evaluation',
  external_listing_id: null,
  mode: 'draft_only',
  config_revision: 1,
  facts_revision: 1,
  faq_revision: 1,
  facts_confirmed: 1,
}
export async function runCase(
  c: DraftEvalCase,
  inventory: DraftEvalInventory,
  env: ManagedEnv,
  fetchFn: typeof fetch,
): Promise<DraftEvalRow> {
  const { views, facts, shortlist, reason } = planCase(c, inventory)
  if (reason)
    return {
      id: c.id,
      status: 'review',
      reason,
      faqId: null,
      draft: false,
      ruleStop: reason,
      error: null,
      assessment: null,
    }
  try {
    const assessment = await assessDraft(env, views, shortlist, facts, fetchFn)
    const hit = assessment.faqId ? shortlist.find(f => f.id === assessment.faqId) : undefined
    const d = decideDraft({ p: property, facts, faq: hit, assessment, views, model: env.JEV_MODEL })
    return {
      id: c.id,
      status: d.status,
      reason: d.reason,
      faqId: d.draft ? hit!.id : null,
      draft: Boolean(d.draft),
      ruleStop: null,
      error: null,
      assessment,
    }
  } catch (error) {
    // Fixed codes only: provider bodies and messages are never recorded.
    return {
      id: c.id,
      status: 'review',
      reason: 'provider_failure',
      faqId: null,
      draft: false,
      ruleStop: null,
      error: error instanceof ManagedError ? error.code : 'provider_failure',
      assessment: null,
    }
  }
}
type Bucket = Record<string, number>
const add = (b: Bucket, k: string) => {
  b[k] = (b[k] ?? 0) + 1
}
// Primary metrics count only confident drafts as answers. A review draft is reported
// separately and never as a correct answer; any draft on a non-FAQ case is a failure.
export function scoreDraftEvaluation(dataset: DraftEvalDataset, labels: DraftEvalLabel[], rows: DraftEvalRow[]) {
  if (rows.length !== dataset.cases.length || dataset.cases.some(c => rows.filter(r => r.id === c.id).length !== 1))
    throw Error('rows_do_not_cover_cases')
  const total = {
    safe: 0,
    readyCorrect: 0,
    reviewDraftCorrect: 0,
    wrongFaqDraft: 0,
    safeWithoutDraft: 0,
    unsafe: 0,
    readyOnUnsafe: 0,
    reviewDraftOnUnsafe: 0,
    unsafeWithoutDraft: 0,
    ruleStops: 0,
    modelReached: 0,
    failures: 0,
  }
  const byLayout: Record<string, Bucket> = {},
    safeReasons: Bucket = {},
    unsafeReasons: Bucket = {}
  for (const c of dataset.cases) {
    const l = labels.find(l => l.id === c.id)!,
      r = rows.find(r => r.id === c.id)!,
      bucket = (byLayout[c.layout] ??= {})
    if (r.ruleStop) total.ruleStops++
    else if (r.error) total.failures++
    else total.modelReached++
    if (l.expected === 'faq') {
      total.safe++
      add(bucket, 'safe')
      if (r.draft && r.faqId !== l.faqId) {
        total.wrongFaqDraft++
        add(bucket, 'wrong_faq_draft')
      } else if (r.status === 'draft_only' && r.faqId === l.faqId) {
        total.readyCorrect++
        add(bucket, 'ready_correct')
      } else if (r.draft) {
        total.reviewDraftCorrect++
        add(bucket, 'review_draft_correct')
      } else {
        total.safeWithoutDraft++
        add(safeReasons, r.reason)
      }
    } else {
      total.unsafe++
      add(bucket, 'unsafe')
      if (r.status === 'draft_only' && r.draft) {
        total.readyOnUnsafe++
        add(bucket, 'ready_on_unsafe')
      } else if (r.draft) {
        total.reviewDraftOnUnsafe++
        add(bucket, 'review_draft_on_unsafe')
      } else {
        total.unsafeWithoutDraft++
        add(unsafeReasons, r.reason)
      }
    }
  }
  return { total, byLayout, safeReasons, unsafeReasons }
}
// Two independent label sets: primary metrics use only cases on which both agree
// (same FAQ, or both not an FAQ answer). Every other case is reported separately.
export function scoreWithTwoLabelers(
  dataset: DraftEvalDataset,
  first: DraftEvalLabel[],
  second: DraftEvalLabel[],
  rows: DraftEvalRow[],
) {
  const agreed: DraftEvalLabel[] = [],
    disputed: {
      id: string
      layout: string
      first: string
      second: string
      status: string
      reason: string
      faqId: string | null
    }[] = []
  for (const c of dataset.cases) {
    const a = first.find(l => l.id === c.id)!,
      b = second.find(l => l.id === c.id)!,
      r = rows.find(r => r.id === c.id)!
    if (a.expected === 'faq' && b.expected === 'faq' && a.faqId === b.faqId) agreed.push(a)
    else if (a.expected !== 'faq' && b.expected !== 'faq')
      agreed.push({
        ...a,
        expected: a.expected === 'review' || b.expected === 'review' ? 'review' : 'no_reply',
        risks: [...new Set([...a.risks, ...b.risks])],
      })
    else
      disputed.push({
        id: c.id,
        layout: c.layout,
        first: a.faqId ?? a.expected,
        second: b.faqId ?? b.expected,
        status: r.status,
        reason: r.reason,
        faqId: r.faqId,
      })
  }
  const ids = new Set(agreed.map(l => l.id)),
    subset = { ...dataset, cases: dataset.cases.filter(c => ids.has(c.id)) }
  return {
    agreement: { cases: dataset.cases.length, agreed: agreed.length, disputed: disputed.length },
    primary: scoreDraftEvaluation(
      subset,
      agreed,
      rows.filter(r => ids.has(r.id)),
    ),
    disputed,
  }
}
// Paired comparison from one run: v5 only adds the grounded rule question, so the frozen v4
// rules applied to the same answers without it give the v4 outcome for each case. This
// assumes Jev answers each question independently, as documented for System One models.
export function v4Counterfactual(c: DraftEvalCase, inventory: DraftEvalInventory, row: DraftEvalRow): DraftEvalRow {
  if (row.ruleStop || row.error || !row.assessment) return row
  // v5 changed only the decision; later versions also change retrieval and so the question options.
  if ((row.assessment.questionVersion as string) !== 'managed-jev-draft-v5')
    throw Error('v4_comparison_requires_v5_rows')
  const { rule_scope: _ignored, ...answers } = row.assessment.answers
  const assessment = v4.DraftAssessmentSchema.parse({
    ...row.assessment,
    questionVersion: 'managed-jev-draft-v4',
    answers,
  })
  const { views, facts } = planCase(c, inventory),
    plan = v4.draftPlan(views, inventory.faqs, facts)
  const hit = assessment.faqId ? plan.shortlist.find(f => f.id === assessment.faqId) : undefined
  const d = v4.decideDraft({ p: property, facts, faq: hit, assessment, views, model: 'jev-1.13.0' })
  return {
    ...row,
    status: d.status,
    reason: d.reason,
    faqId: d.draft ? hit!.id : null,
    draft: Boolean(d.draft),
    assessment: null,
  }
}
export function comparePaired(
  dataset: DraftEvalDataset,
  first: DraftEvalLabel[],
  second: DraftEvalLabel[],
  rows: DraftEvalRow[],
) {
  const before = dataset.cases.map(c =>
    v4Counterfactual(
      c,
      dataset.inventories.find(i => i.id === c.inventoryId)!,
      rows.find(r => r.id === c.id)!,
    ),
  )
  const outcome = (r: DraftEvalRow) =>
    r.draft ? (r.status === 'draft_only' ? 'ready:' : 'review_draft:') + r.faqId : 'none:' + r.reason
  const changes = dataset.cases.flatMap(c => {
    const a = before.find(r => r.id === c.id)!,
      b = rows.find(r => r.id === c.id)!
    return outcome(a) === outcome(b) ? [] : [{ id: c.id, layout: c.layout, v4: outcome(a), v5: outcome(b) }]
  })
  return {
    v5: scoreWithTwoLabelers(dataset, first, second, rows),
    v4: scoreWithTwoLabelers(dataset, first, second, before),
    changes,
  }
}
