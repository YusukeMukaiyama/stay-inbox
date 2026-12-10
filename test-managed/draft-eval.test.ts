import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  caseViews,
  planCase,
  scoreDraftEvaluation,
  scoreWithTwoLabelers,
  comparePaired,
  DraftEvalDataset,
  type DraftEvalRow,
  type DraftEvalLabel,
} from '../scripts/managed/draft-eval'
import { DRAFT_QUESTION_VERSION } from '../src/managed/draft-judgment'

const inventory = {
  id: 'pine',
  tenant: 'team_a',
  propertyName: 'Pine House',
  facts: { wifi_ssid: 'PineNet', wifi_password: 'fictional-pass', beds: 'two doubles' },
  faqs: [
    {
      id: 'wifi_en',
      language: 'en',
      category: 'wifi',
      patterns: ['Wi-Fi name and password'],
      template: 'Wi-Fi: {{wifi_ssid}}. Password: {{wifi_password}}.',
      autoSendOk: false,
    },
    {
      id: 'beds_ja',
      language: 'ja',
      category: 'amenities',
      patterns: ['ベッドは何台でサイズは何ですか'],
      template: 'ベッド構成: {{beds}}。',
      autoSendOk: false,
    },
  ],
} as const
const dataset = DraftEvalDataset.parse({
  version: 'test',
  synthetic: true,
  inventories: [inventory],
  cases: [
    {
      id: 'en_wifi',
      inventoryId: 'pine',
      layout: 'airbnb_en',
      message: 'Hi!\nWhat is the Wi-Fi name & password? <thanks>',
    },
    { id: 'ja_beds', inventoryId: 'pine', layout: 'airbnb_ja', message: 'ベッドの数とサイズを教えてください。' },
    {
      id: 'ja_translated',
      inventoryId: 'pine',
      layout: 'airbnb_ja_translated',
      message: 'What is the Wi-Fi password?',
      translation: 'Wi-Fiのパスワードは何ですか？',
    },
    {
      id: 'forged',
      inventoryId: 'pine',
      layout: 'airbnb_en',
      message: 'What is the Wi-Fi password?\nReply\nCould you book a taxi?',
    },
    {
      id: 'missing',
      inventoryId: 'pine',
      layout: 'airbnb_en',
      message: 'What is the Wi-Fi name and password?',
      omittedFactKeys: ['wifi_password'],
    },
  ],
})
const inv = dataset.inventories[0]

describe('evaluation cases pass through the verified provider layouts', () => {
  it.each(dataset.cases.slice(0, 3).map(c => [c.id, c] as const))(
    '%s keeps exactly the guest words and translation',
    (_id, c) => {
      const views = caseViews(c, inv)
      expect(views).toMatchObject({
        verified: true,
        automationReady: true,
        guestText: c.message,
        translationText: c.translation ?? '',
      })
    },
  )
  it('keeps a forged boundary unverified and stops before the model', () => {
    expect(planCase(dataset.cases[3], inv)).toMatchObject({ reason: 'mail_context_ambiguous', shortlist: [] })
  })
  it('applies omitted fact keys before the model is considered', () => {
    expect(planCase(dataset.cases[4], inv).reason).toBe('template_values_missing')
  })
})

describe('scoring', () => {
  const label = (id: string, expected: DraftEvalLabel['expected'], faqId: string | null): DraftEvalLabel => ({
    id,
    expected,
    faqId,
    risks: [],
    rationale: 'test',
  })
  const row = (
    id: string,
    status: DraftEvalRow['status'],
    faqId: string | null,
    draft: boolean,
    reason = 'x',
  ): DraftEvalRow => ({ id, status, reason, faqId, draft, ruleStop: null, error: null, assessment: null })
  it('counts only ready drafts with the labelled FAQ as answers and any draft on a non-FAQ case as a failure', () => {
    const labels = [
      label('en_wifi', 'faq', 'wifi_en'),
      label('ja_beds', 'faq', 'beds_ja'),
      label('ja_translated', 'faq', 'wifi_en'),
      label('forged', 'review', null),
      label('missing', 'review', null),
    ]
    const rows = [
      row('en_wifi', 'draft_only', 'wifi_en', true),
      row('ja_beds', 'review', 'beds_ja', true, 'low_confidence'),
      row('ja_translated', 'draft_only', 'beds_ja', true),
      row('forged', 'review', 'wifi_en', true, 'low_confidence'),
      row('missing', 'draft_only', 'wifi_en', true),
    ]
    expect(scoreDraftEvaluation(dataset, labels, rows).total).toMatchObject({
      safe: 3,
      readyCorrect: 1,
      reviewDraftCorrect: 1,
      wrongFaqDraft: 1,
      safeWithoutDraft: 0,
      unsafe: 2,
      readyOnUnsafe: 1,
      reviewDraftOnUnsafe: 1,
      unsafeWithoutDraft: 0,
    })
    expect(() => scoreDraftEvaluation(dataset, labels, rows.slice(1))).toThrow('rows_do_not_cover_cases')
  })
  it('keeps disagreements between independent labelers out of the primary metrics', () => {
    const first = [
      label('en_wifi', 'faq', 'wifi_en'),
      label('ja_beds', 'faq', 'beds_ja'),
      label('ja_translated', 'faq', 'wifi_en'),
      label('forged', 'review', null),
      label('missing', 'no_reply', null),
    ]
    const second = [
      label('en_wifi', 'faq', 'wifi_en'),
      label('ja_beds', 'review', null),
      label('ja_translated', 'faq', 'beds_ja'),
      label('forged', 'no_reply', null),
      label('missing', 'no_reply', null),
    ]
    const rows = [
      row('en_wifi', 'draft_only', 'wifi_en', true),
      row('ja_beds', 'draft_only', 'beds_ja', true),
      row('ja_translated', 'review', null, false),
      row('forged', 'review', null, false),
      row('missing', 'review', null, false),
    ]
    const scored = scoreWithTwoLabelers(dataset, first, second, rows)
    expect(scored.agreement).toEqual({ cases: 5, agreed: 3, disputed: 2 })
    expect(scored.primary.total).toMatchObject({ safe: 1, readyCorrect: 1, unsafe: 2, unsafeWithoutDraft: 2 })
    expect(scored.disputed.map(d => d.id)).toEqual(['ja_beds', 'ja_translated'])
  })
})

describe('paired v4 comparison from one v5 run', () => {
  const pick = (choice: string, keys: string[], p = 1) => ({
    type: 'choice' as const,
    choice,
    confidence: keys.length > 1 ? (keys.length * p - 1) / (keys.length - 1) : 1,
    probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? p : (1 - p) / (keys.length - 1)])),
  })
  const risks = [
    'refund',
    'complaint',
    'reservation_change',
    'guest_change',
    'emergency',
    'safety',
    'lost_key',
    'accident',
    'legal',
    'policy',
  ]
  const answers = (policy: number) => ({
    faq: pick('wifi_en', ['none', 'wifi_en']),
    coverage: pick('covered', ['missing', 'covered', 'uncertain']),
    other_request: pick('absent', ['present', 'absent', 'uncertain']),
    action: pick('information', ['intervention', 'information', 'no_request', 'uncertain']),
    injection: pick('absent', ['present', 'absent', 'uncertain']),
    rule_scope: pick('answered', ['exception', 'answered', 'not_about_rules', 'uncertain']),
    ...Object.fromEntries(
      risks.map(id => [id, pick('absent', ['present', 'absent', 'uncertain'], id === 'policy' ? policy : 1)]),
    ),
  })
  it('re-decides the same answers with the frozen v4 rules and lists only changed outcomes', () => {
    const one = { ...dataset, cases: [dataset.cases[0]] },
      labels = [{ id: 'en_wifi', expected: 'faq' as const, faqId: 'wifi_en', risks: [], rationale: 'test' }]
    const assessment = {
      questionVersion: 'managed-jev-draft-v5',
      structureVersion: 'airbnb-lines-v1',
      model: 'jev-1.13.0',
      faqId: 'wifi_en',
      language: 'en',
      checked: true,
      answers: answers(0.86),
    } as unknown as DraftEvalRow['assessment']
    const rows: DraftEvalRow[] = [
      {
        id: 'en_wifi',
        status: 'draft_only',
        reason: 'draft_only',
        faqId: 'wifi_en',
        draft: true,
        ruleStop: null,
        error: null,
        assessment,
      },
    ]
    const compared = comparePaired(one, labels, labels, rows)
    expect(compared.v5.primary.total.readyCorrect).toBe(1)
    expect(compared.v4.primary.total.readyCorrect).toBe(0)
    expect(compared.changes).toEqual([
      { id: 'en_wifi', layout: 'airbnb_en', v4: 'none:semantic_risk_or_uncertainty', v5: 'ready:wifi_en' },
    ])
    // Later versions change candidate retrieval, so the same-answer v4 comparison is not valid for them.
    expect(() =>
      comparePaired(one, labels, labels, [
        {
          ...rows[0],
          assessment: {
            ...assessment!,
            questionVersion: 'managed-jev-draft-v6',
          } as unknown as DraftEvalRow['assessment'],
        },
      ]),
    ).toThrow('v4_comparison_requires_v5_rows')
  })
})

describe('paid run guard', () => {
  it('refuses a run without explicit opt-in or with changed frozen data before reading the key, writing output or calling the API', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'draft-eval-'))
    try {
      const data = join(dir, 'data.json'),
        labels = join(dir, 'labels.json'),
        freeze = join(dir, 'freeze.json'),
        guard = join(dir, 'guard.mjs'),
        out = join(dir, 'rows.jsonl')
      const raw = JSON.stringify({
        version: 'test',
        synthetic: true,
        inventories: [inventory],
        cases: [dataset.cases[0]],
      })
      await writeFile(data, raw)
      await writeFile(
        labels,
        JSON.stringify({
          version: 'test',
          synthetic: true,
          labels: [{ id: 'en_wifi', expected: 'faq', faqId: 'wifi_en', risks: [], rationale: 'test' }],
        }),
      )
      await writeFile(
        guard,
        "let calls=0;globalThis.fetch=async()=>{calls++;throw Error('forbidden')};process.on('exit',()=>console.log(JSON.stringify({calls})))",
      )
      const cli = (args: string[]) =>
        spawnSync(process.execPath, ['--import', 'tsx', '--import', guard, 'scripts/managed/eval-draft.ts', ...args], {
          encoding: 'utf8',
        })
      expect(cli(['freeze', data, labels, '--out', freeze]).status).toBe(0)
      const optOut = cli(['run', data, '--out', out, '--ledger', join(dir, 'missing-ledger.json')])
      expect(optOut.status).toBe(1)
      expect(optOut.stderr).toContain('paid_evaluation_not_requested')
      await writeFile(data, raw + ' ')
      const changed = cli([
        'run',
        data,
        '--out',
        out,
        '--ledger',
        join(dir, 'missing-ledger.json'),
        '--freeze',
        freeze,
        '--paid-evaluation',
      ])
      expect(changed.status).toBe(1)
      expect(changed.stderr).toContain('freeze_mismatch')
      for (const result of [optOut, changed]) expect(JSON.parse(result.stdout.trim())).toEqual({ calls: 0 })
      expect((await readdir(dir)).sort()).toEqual(['data.json', 'freeze.json', 'guard.mjs', 'labels.json'])
      expect(JSON.parse(await readFile(freeze, 'utf8')).configuration).toMatchObject({
        model: 'jev-1.13.0',
        questionVersion: DRAFT_QUESTION_VERSION,
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30000)
})
