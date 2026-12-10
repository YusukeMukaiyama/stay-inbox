import { test, expect, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import type {
  ReferenceReviewDto,
  UatSheetDto,
  MeDto,
  PropertyDto,
  InboxDto,
  FaqDto,
  InboxMetricsDto,
  InboxEvaluationDto,
  EvaluationSummaryDto,
  ReadinessDto,
  BetaMailboxDto,
  StatusDto,
  NotificationSettingsDto,
  SharedWorkDto,
  SharedWorkResponseDto,
} from '../src/managed/ui-contracts'

for (const width of [375, 1280])
  test(`reference reply confirms values before copying at ${width}px`, async ({ page }, testInfo) => {
    test.setTimeout(30000)
    await apiFixture(page)
    await page.setViewportSize({ width, height: 900 })
    const id = '88888888-8888-4888-8888-888888888888'
    let state: ReferenceReviewDto = {
      sourceKey: 'a'.repeat(43),
      revisionKey: 'b'.repeat(43),
      confirmed: null,
      proposal: {
        version: 'reference-prediction-v1',
        kind: 'prediction',
        knownFactsJa: [],
        assumptions: [
          {
            id: 'a1',
            kind: 'permission',
            sourceIds: [],
            labelJa: '荷物預かりの可否',
            suggestedJa: '今回のご予約では荷物をお預かりできます。',
            reasonJa: '一般的な推測です。今回の可否は未確認です。',
            basis: 'general_guess',
            scope: 'this_case',
          },
          {
            id: 'a2',
            kind: 'time',
            sourceIds: [],
            labelJa: '確認済みの受取期限',
            suggestedJa: '18:00までにお受け取りください。',
            reasonJa: '一般的な推測です。期限は未確認です。',
            basis: 'general_guess',
            scope: 'this_case',
          },
        ],
        language: 'zh-Hant',
        summaryJa: '荷物を預けられるか、受取期限を知りたい。',
        checksJa: ['今回、荷物を預かれるか', '受取期限'],
        conditionJa: '預かり可能・受取期限と確認した場合のみ',
        replyJa: '今回のご予約では荷物をお預かりできます。18:00までにお受け取りください。',
        replyPartsJa: [
          { textJa: '今回のご予約では荷物をお預かりできます。', assumptionId: 'a1' },
          { textJa: '18:00までにお受け取りください。', assumptionId: 'a2' },
        ],
        replyNative: '這次住宿可以為您寄放行李。請於18:00前取回。',
      },
    }
    const writes: unknown[] = []
    await page.route('**/api/inbox/' + id, route =>
      route.fulfill({
        json: {
          ...inbox[0],
          id,
          status: 'review',
          reason: 'semantic_faq_missing',
          content: {
            ...inbox[0].content,
            subject: '荷物預かりについて',
            draft: '',
            airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/999',
          },
          reference: state,
        },
      }),
    )
    await page.route('**/api/inbox/' + id + '/reference', async route => {
      if (route.request().method() === 'PUT') {
        if (width === 375) await new Promise(resolve => setTimeout(resolve, 16000))
        const body = route.request().postDataJSON()
        writes.push(body)
        state = {
          ...state,
          revisionKey: 'c'.repeat(43),
          confirmed: {
            values: body.values,
            at: Date.now(),
            replyJa: '今回のご予約では荷物をお預かりできます。18:30までにお受け取りください。',
            replyNative: '這次住宿可以為您寄放行李。請於18:30前取回。',
          },
        }
      }
      return route.fulfill({ json: state })
    })
    await page.goto('/?inbox=' + id)
    await expect(page.getByRole('heading', { name: '参考回答（アルファ版）', exact: true })).toBeVisible()
    await expect(
      page.getByText('未確認の内容を含む参考回答です。確認事項を確かめ、違う内容は日本語で修正してください。', {
        exact: true,
      }),
    ).toBeVisible()
    const save = page.getByRole('button', { name: '確認結果を保存して完成', exact: true })
    const copy = page.getByRole('button', { name: '完成文をコピー', exact: true })
    await expect(save).toBeDisabled()
    await expect(copy).toBeDisabled()
    await expect(page.getByLabel('荷物預かりの可否', { exact: true })).toHaveValue(
      '今回のご予約では荷物をお預かりできます。',
    )
    await page.getByLabel('この内容で回答してよいと確認しました', { exact: true }).nth(0).check()
    await expect(save).toBeDisabled()
    await page.getByLabel('確認済みの受取期限', { exact: true }).fill('18:30までにお受け取りください。')
    // The edited sentence replaces exactly its own part of the reply before anything is saved.
    await expect(
      page.getByText('今回のご予約では荷物をお預かりできます。18:30までにお受け取りください。', { exact: true }),
    ).toBeVisible()
    await page.getByLabel('この内容で回答してよいと確認しました', { exact: true }).nth(1).check()
    await save.click()
    await expect(page.getByText('這次住宿可以為您寄放行李。請於18:30前取回。', { exact: true })).toBeVisible({
      timeout: 20000,
    })
    await expect(copy).toBeDisabled()
    await page.getByLabel('完成文を読み、ゲストに伝える内容を確認しました', { exact: true }).check()
    await expect(copy).toBeEnabled()
    expect(writes).toEqual([
      {
        sourceKey: 'a'.repeat(43),
        revisionKey: 'b'.repeat(43),
        values: {
          kind: 'prediction',
          confirmedAssumptionIds: ['a1', 'a2'],
          valuesJa: ['今回のご予約では荷物をお預かりできます。', '18:30までにお受け取りください。'],
          assumptionsApproved: true,
        },
      },
    ])
    await noPageOverflow(page)
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: testInfo.outputPath('reference-completed.png'), fullPage: true })
    await page.getByLabel('確認済みの受取期限', { exact: true }).fill('19:00までにお受け取りください。')
    await expect(copy).toBeDisabled()
    await expect(page.getByText('這次住宿可以為您寄放行李。請於18:30前取回。', { exact: true })).toHaveCount(0)
  })

test('a reference with a blank cannot be saved until the host replaces the 【 】', async ({ page }) => {
  test.setTimeout(30000)
  await apiFixture(page)
  const id = '88888888-8888-4888-8888-888888888888'
  const blank = '荷物のお預かりは【お受けできます／お受けできません】。'
  const state: ReferenceReviewDto = {
    sourceKey: 'a'.repeat(43),
    revisionKey: 'b'.repeat(43),
    confirmed: null,
    proposal: {
      version: 'reference-prediction-v1',
      kind: 'prediction',
      knownFactsJa: [],
      assumptions: [
        {
          id: 'a1',
          kind: 'permission',
          sourceIds: [],
          labelJa: '荷物預かりの可否',
          suggestedJa: blank,
          reasonJa: '根拠がなく、推測していません。今回の可否は未確認です。',
          basis: 'general_guess',
          scope: 'this_case',
        },
      ],
      language: 'ja',
      summaryJa: '荷物を預けられるか知りたい。',
      checksJa: ['今回、荷物を預かれるか'],
      conditionJa: '空欄を確認して埋めてから使う参考案です。',
      replyJa: blank,
      replyPartsJa: [{ textJa: blank, assumptionId: 'a1' }],
      replyNative: '',
    },
  }
  await page.route('**/api/inbox/' + id, route =>
    route.fulfill({
      json: {
        ...inbox[0],
        id,
        status: 'review',
        reason: 'semantic_faq_missing',
        content: {
          ...inbox[0].content,
          subject: '荷物預かりについて',
          draft: '',
          airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/999',
        },
        reference: state,
      },
    }),
  )
  await page.route('**/api/inbox/' + id + '/reference', route => route.fulfill({ json: state }))
  await page.goto('/?inbox=' + id)
  await expect(page.getByText('参考返信文（空欄あり・未確認）', { exact: true })).toBeVisible()
  await expect(
    page.getByText(
      '【 】は物件情報になく、推測していない点です。確認して、ゲストに伝える日本語の文に書き換えてください。',
      {
        exact: true,
      },
    ),
  ).toBeVisible()
  const save = page.getByRole('button', { name: '確認結果を保存して完成', exact: true })
  const sentence = page.getByLabel('荷物預かりの可否', { exact: true })
  const confirmed = page.getByLabel('この内容で回答してよいと確認しました', { exact: true })
  await confirmed.check()
  // The 【 】 is still in the sentence, so nothing can be saved even though it is marked as confirmed.
  await expect(save).toBeDisabled()
  // Editing a sentence withdraws its confirmation; the host confirms the filled sentence again.
  await sentence.fill('荷物のお預かりはお受けできます。')
  await expect(save).toBeDisabled()
  await confirmed.check()
  await expect(save).toBeEnabled()
  await sentence.fill(blank)
  await confirmed.check()
  await expect(save).toBeDisabled()
})

test('says so when a confirmed reply has no translation, and keeps the Japanese reply', async ({ page }) => {
  test.setTimeout(30000)
  await apiFixture(page)
  const id = '88888888-8888-4888-8888-888888888888'
  const sentence = '荷物のお預かりはお受けできます。'
  const state: ReferenceReviewDto = {
    sourceKey: 'a'.repeat(43),
    revisionKey: 'b'.repeat(43),
    confirmed: {
      values: { kind: 'prediction', confirmedAssumptionIds: ['a1'], valuesJa: [sentence], assumptionsApproved: true },
      at: Date.now(),
      replyJa: sentence,
      replyNative: '',
    },
    proposal: {
      version: 'reference-prediction-v1',
      kind: 'prediction',
      knownFactsJa: [],
      assumptions: [
        {
          id: 'a1',
          kind: 'permission',
          sourceIds: [],
          labelJa: '荷物預かりの可否',
          suggestedJa: sentence,
          reasonJa: '直接の根拠がなく、今回の可否は未確認です。',
          basis: 'general_guess',
          scope: 'this_case',
        },
      ],
      language: 'en',
      summaryJa: '荷物を預けられるか知りたい。',
      checksJa: ['今回、荷物を預かれるか'],
      conditionJa: '確認してから使う参考案です。',
      replyJa: sentence,
      replyPartsJa: [{ textJa: sentence, assumptionId: 'a1' }],
      replyNative: '',
    },
  }
  await page.route('**/api/inbox/' + id, route =>
    route.fulfill({
      json: {
        ...inbox[0],
        id,
        status: 'review',
        reason: 'semantic_faq_missing',
        content: { ...inbox[0].content, subject: '荷物預かりについて', draft: '' },
        reference: state,
      },
    }),
  )
  await page.route('**/api/inbox/' + id + '/reference', route => route.fulfill({ json: state }))
  await page.goto('/?inbox=' + id)
  await expect(page.getByText('完成文', { exact: true })).toBeVisible()
  await expect(page.getByText(sentence, { exact: true }).first()).toBeVisible()
  await expect(
    page.getByText(
      'ゲストの言語への訳は、訳し戻して照合できなかったため付けていません。日本語の文をAirbnbで送ると、自動翻訳で届きます。',
      { exact: true },
    ),
  ).toBeVisible()
})

for (const width of [375, 1280])
  test(`UAT sheet refresh and end are operator-only actions at ${width}px`, async ({ page }, testInfo) => {
    await betaFixture(page)
    await page.setViewportSize({ width, height: 900 })
    await page.route('**/api/me', route => route.fulfill({ json: { ...me, operator: true, betaEnabled: true } }))
    let current: UatSheetDto = {
      connected: true,
      active: true,
      url: 'https://docs.google.com/spreadsheets/d/' + 'A'.repeat(44) + '/edit',
      startedAt: Date.now(),
      endsAt: Date.now() + 7 * 86400000,
      lastSyncedAt: Date.now(),
      lastError: null,
    }
    const writes: { method: string; path: string; csrf?: string }[] = []
    await page.route('**/api/uat-sheet**', async route => {
      const req = route.request()
      if (req.method() !== 'GET')
        writes.push({ method: req.method(), path: new URL(req.url()).pathname, csrf: req.headers()['x-csrf-token'] })
      if (req.method() === 'DELETE') current = { ...current, connected: false, active: false }
      return route.fulfill({ json: current })
    })
    await page.goto('/?view=connections')
    await expect(page.getByRole('button', { name: '接続を解除', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'UAT確認シートを開く' })).toHaveAttribute('href', current.url!)
    await page.getByRole('button', { name: 'シートの記録を更新' }).click()
    await expect.poll(() => writes.length).toBe(1)
    page.once('dialog', dialog => dialog.dismiss())
    await page.getByRole('button', { name: 'UATの自動記録を終了' }).click()
    expect(writes).toHaveLength(1)
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: 'UATの自動記録を終了' }).click()
    await expect(page.getByText('自動記録は停止中', { exact: true })).toBeVisible()
    expect(writes).toEqual([
      { method: 'POST', path: '/api/uat-sheet/sync', csrf: 'synthetic-csrf' },
      { method: 'DELETE', path: '/api/uat-sheet', csrf: 'synthetic-csrf' },
    ])
    await noPageOverflow(page)
    await page.screenshot({ path: testInfo.outputPath('uat-sheet.png'), fullPage: true })
    await page.route('**/api/me', route => route.fulfill({ json: { ...me, operator: false, betaEnabled: true } }))
    await page.reload()
    await expect(page.getByRole('heading', { name: 'UAT確認用スプレッドシート' })).toHaveCount(0)
  })

test('shows an automatically detected host reply as completed and offers no duplicate handling action', async ({
  page,
}, testInfo) => {
  await apiFixture(page)
  const id = '88888888-8888-4888-8888-888888888888'
  const item = { ...inbox[0], id, status: 'closed', reason: 'host_reply_confirmed' }
  await page.route('**/api/inbox/' + id, route => route.fulfill({ json: item }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?inbox=' + id)
  await expect(page.getByText('返信検知・自動対応済み', { exact: true })).toBeVisible()
  await expect(
    page.getByText('この問い合わせに対するホスト返信を確認し、自動で対応済みにしました。', { exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toHaveCount(0)
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('auto-host-reply-mobile.png'), fullPage: true })
})

const property: PropertyDto = {
  id: '66666666-6666-4666-8666-666666666666',
  tenant_id: 'synthetic-tenant',
  name: '合成テスト物件',
  external_listing_id: null,
  mode: 'draft_only',
  config_revision: 1,
  facts_revision: 1,
  faq_revision: 1,
  facts_confirmed: 1,
}
const faq: FaqDto = {
  id: 'wifi_ja',
  language: 'ja',
  category: 'wifi',
  patterns: ['Wi-Fiは？'],
  template: 'Wi-Fi: {{wifi_ssid}}',
  autoSendOk: false,
}
const me: MeDto = {
  tenantId: property.tenant_id,
  userId: 'synthetic-owner',
  role: 'owner',
  csrf: 'synthetic-csrf',
  organizations: [{ id: property.tenant_id, name: '合成組織', role: 'owner' }],
  sendEnabled: false,
  autoReleased: false,
  draftsEnabled: false,
}
const inbox: InboxDto[] = [
  {
    id: 'wifi',
    propertyId: property.id,
    suggestedListingId: null,
    status: 'draft_only',
    reason: 'draft_only',
    urgent: false,
    createdAt: 2000,
    content: { subject: 'Wi-Fiについて', body: 'Wi-Fiは？', draft: 'Wi-Fi: Synthetic Guest' },
  },
  {
    id: 'key',
    propertyId: null,
    suggestedListingId: null,
    status: 'review',
    reason: 'danger_tripwire',
    urgent: true,
    createdAt: 1000,
    content: { subject: '鍵をなくしました', body: '鍵をなくしました。今夜入れません。', draft: '' },
  },
]
const metrics: InboxMetricsDto = {
  days: 30,
  since: 1000,
  overdueAfterMinutes: 180,
  smallEditMaxPercent: 20,
  counts: { received: 7, notified: 5, opened: 2, handled: 5, open: 2, overdue: 1 },
  medians: { notifiedToOpened: { medianMs: 2700000, sample: 2 }, notifiedToHandled: { medianMs: 8100000, sample: 4 } },
  edits: { unchanged: 1, small: 1, large: 1, noPreparedDraft: 1, notSaved: 1 },
}
const readiness: ReadinessDto = {
  checkedAt: 1000,
  counts: { properties: 1, mapped: 1, factsConfirmed: 1, withFaq: 1, configured: 1 },
  canReceiveMail: false,
  canPrepareDrafts: false,
  canNotifyLine: false,
  steps: [
    { id: 'gmail', status: 'ready', label: 'Gmailを接続', detail: 'Gmailは接続済みです。', view: 'connections' },
    { id: 'property', status: 'ready', label: '物件を登録', detail: '1物件を登録済みです。', view: 'properties' },
    {
      id: 'matching',
      status: 'ready',
      label: '問い合わせと物件を結び付ける',
      detail: '物件IDを登録済みです。',
      view: 'properties',
    },
    { id: 'facts', status: 'ready', label: '物件の事実を確認', detail: '物件情報を確認済みです。', view: 'properties' },
    { id: 'faq', status: 'ready', label: 'FAQの回答を確認', detail: 'FAQ公開済みです。', view: 'properties' },
    {
      id: 'intake',
      status: 'stopped',
      label: '新着の取り込み',
      detail: '新着の検証期間は終了しています。新しい問い合わせはGmailかAirbnbで直接確認してください。',
      view: 'notifications',
    },
    {
      id: 'judgment',
      status: 'stopped',
      label: '通常質問の返信案判定',
      detail: '新着の取り込みが止まっています。保存済みの案は確認できます。',
      view: 'notifications',
    },
    {
      id: 'line',
      status: 'stopped',
      label: 'LINEへの通知',
      detail: 'LINE通知は停止しています。',
      view: 'notifications',
    },
  ],
}
// The intake ended, matching the readiness fixture: nothing new is read or notified.
const status: StatusDto = {
  checkedAt: 1000,
  intake: 'ended',
  startedAt: 1000,
  endsAt: 2000,
  gmail: 'ok',
  line: 'stopped',
  usage: { reads: 3, jev: 4, line: 2 },
  limits: { reads: 30, jev: 120, line: 70 },
  inbox: { open: 2, urgent: 1, drafts: 1 },
}
async function apiFixture(
  page: Page,
  options: {
    role?: MeDto['role']
    send?: boolean
    auditDelay?: Promise<void>
    rejectApproval?: boolean
    hostile?: boolean
    reading?: InboxDto['reading']
  } = {},
) {
  const writes: { path: string; method: string; body: Record<string, unknown>; csrf: string | undefined }[] = []
  await page.route('**/api/**', async route => {
    const request = route.request(),
      path = new URL(request.url()).pathname,
      method = request.method()
    const respond = (body: unknown, status = 200) => route.fulfill({ status, json: body })
    if (method !== 'GET')
      writes.push({ path, method, body: request.postDataJSON(), csrf: request.headers()['x-csrf-token'] })
    if (path === '/api/me') return respond({ ...me, role: options.role ?? 'owner', sendEnabled: Boolean(options.send) })
    if (path === '/api/properties') return respond([{ ...property, mode: options.send ? 'manual' : 'draft_only' }])
    if (path.endsWith('/facts'))
      return respond({ facts: { wifi_ssid: 'Synthetic Guest' }, revision: 1, confirmed: true })
    if (path.endsWith('/faqs')) return respond({ faqs: [faq], revision: 1 })
    if (path === '/api/sheets/connection') return respond({ connected: false })
    if (path.endsWith('/sheets')) return respond(null)
    if (path === '/api/import/csv')
      return respond({
        faqs: [{ ...faq, id: 'imported', template: 'CSV未承認テンプレート', autoSendOk: false }],
        published: false,
      })
    const listed = options.hostile
      ? [
          {
            ...inbox[0],
            content: {
              subject: '<img src=x onerror=alert(1)>',
              body: '<script>window.compromised=true</script>',
              draft: '<b>文字列の返信</b>',
            },
          },
        ]
      : options.reading
        ? [{ ...inbox[0], reading: options.reading }, inbox[1]]
        : inbox
    if (path === '/api/inbox') {
      const url = new URL(request.url()),
        filter = url.searchParams.get('filter') ?? 'all'
      const rows = listed.filter(r =>
        filter === 'records'
          ? r.reason === 'no_request_detected' && !r.urgent && (!r.sharedWork || r.sharedWork.state === 'done')
          : !(r.reason === 'no_request_detected' && !r.urgent && (!r.sharedWork || r.sharedWork.state === 'done')) &&
            (filter !== 'drafts' || !!r.content?.draft) &&
            (filter !== 'review' || r.status === 'review' || r.urgent),
      )
      return respond(url.searchParams.get('page') === '1' ? { items: rows, next: null, scope: 'page' } : rows)
    }
    // One inquiry, as opened from the list or from a LINE link.
    const one = path.match(/^\/api\/inbox\/([^/]+)$/)
    if (one && method === 'GET') {
      const item = listed.find(i => i.id === decodeURIComponent(one[1]))
      return item ? respond(item) : respond({ error: 'inbox_not_found' }, 404)
    }
    if (path === '/api/status') return respond(status)
    if (path.endsWith('/shared-work') && method === 'GET') return respond({ work: null, members: [] })
    if (path.endsWith('/conversation')) return respond({ entries: [], truncated: false, unreadable: 0 })
    if (path.endsWith('/approve')) return respond({ error: 'thread_changed' }, options.rejectApproval ? 409 : 503)
    if (path === '/api/audit') {
      await options.auditDelay
      return respond([
        {
          id: 'audit',
          tenant_id: me.tenantId,
          created_at: 1000,
          event: 'faq_published',
          result: 'approved',
          actor_id: me.userId,
          faq_revision: 1,
          facts_revision: 1,
          config_revision: 1,
          decision_json: null,
        },
      ])
    }
    if (path === '/api/members') return respond([{ user_id: me.userId, role: options.role ?? 'owner' }])
    if (path === '/api/connections') return respond([])
    if (path === '/api/readiness') return respond(readiness)
    if (path === '/api/inbox-metrics') return respond(metrics)
    if (path === '/api/live-review')
      return respond({
        enabled: false,
        active: false,
        lineEnabled: false,
        after: null,
        before: null,
        limits: { reads: 0, jev: 0, line: 0 },
        usage: { reads: 0, jev: 0, line: 0 },
        notifications: { pending: 0, accepted: 0, failed: 0 },
        followUps: { pending: 0, accepted: 0, failed: 0 },
      })
    if (path === '/api/operations')
      return respond({
        connections: { active: 0, degraded: 0, reconnectRequired: 0, watchExpiring: 0, syncStale: 0 },
        inbox: { urgentReviews: 1, sendUnknown: 0, oldestUnresolvedAt: 1000 },
        usage: [],
      })
    return respond({ error: 'unexpected_test_request' }, 500)
  })
  return writes
}

// Serves these inquiries for both the list and each inquiry's own view.
async function serveInbox(page: Page, items: InboxDto[] | (() => InboxDto[])) {
  const current = () => (typeof items === 'function' ? items() : items)
  await page.route(/\/api\/inbox(?:\?|$)/, route => {
    const url = new URL(route.request().url()),
      filter = url.searchParams.get('filter') ?? 'all'
    const rows = current().filter(r =>
      filter === 'records'
        ? ['closed', 'sent'].includes(r.status) ||
          (r.reason === 'no_request_detected' && !r.urgent && (!r.sharedWork || r.sharedWork.state === 'done'))
        : !['closed', 'sent'].includes(r.status) &&
          !(r.reason === 'no_request_detected' && !r.urgent && (!r.sharedWork || r.sharedWork.state === 'done')) &&
          (filter !== 'drafts' || !!r.content?.draft) &&
          (filter !== 'review' || r.status === 'review' || r.urgent),
    )
    return route.fulfill({
      json: url.searchParams.get('page') === '1' ? { items: rows, next: null, scope: 'page' } : rows,
    })
  })
  await page.route(/\/api\/inbox\/[^/?]+$/, route => {
    if (route.request().method() !== 'GET') return route.fallback()
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop()!)
    const item = current().find(i => i.id === id)
    return item ? route.fulfill({ json: item }) : route.fulfill({ status: 404, json: { error: 'inbox_not_found' } })
  })
}
// Opens one inquiry from the list, as the owner does after the rich menu.
async function openInquiry(page: Page, id: string) {
  await page.locator(`.inquiry-row[data-id="${id}"]`).click()
  await expect(page.getByRole('button', { name: '← 仕事の一覧へ' })).toBeVisible()
}
const reply = (page: Page) =>
  page.getByRole('textbox', { name: '返信案（送信前に全文を確認してください）', includeHidden: true })

test.beforeEach(async ({ page }) => {
  // Only the local real Worker's HTML/CSS/JS and the explicitly mocked APIs are reachable.
  await page.route('**/*', route =>
    new URL(route.request().url()).origin === 'http://127.0.0.1:8794'
      ? route.continue()
      : route.abort('blockedbyclient'),
  )
})

const recipientSettings: NotificationSettingsDto = {
  revision: 2,
  configured: true,
  enabled: true,
  batchMinutes: 1,
  lineReminders: false,
  monthlyStopAt: 180,
  legacyLineCount: 0,
  emailAvailable: true,
  lineAccount: {
    configured: true,
    officialId: '@stay-test',
    webhookUrl: 'https://app.example.test/webhooks/line/11111111-1111-4111-8111-111111111111',
  },
  month: { key: '2026-10', used: 60, emailOnly: false },
  recipients: [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: '共同ホスト',
      email: 'host@example.test',
      emailEnabled: false,
      lineEnabled: true,
      operator: false,
      emailReady: true,
      lineLinked: true,
      pairPending: false,
      pairReceived: false,
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      name: '運営担当',
      email: 'operator@example.test',
      emailEnabled: true,
      lineEnabled: false,
      operator: true,
      emailReady: true,
      lineLinked: false,
      pairPending: false,
      pairReceived: false,
    },
  ],
}
for (const viewport of [
  { width: 1280, height: 900 },
  { width: 375, height: 812 },
]) {
  test(`notification settings add, save and remove recipients at ${viewport.width}px without exposing sender credentials`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    await apiFixture(page)
    let current = structuredClone(recipientSettings)
    const writes: { body: Record<string, unknown>; csrf?: string }[] = []
    await page.route('**/api/notifications', async route => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON()
        writes.push({ body, csrf: route.request().headers()['x-csrf-token'] })
        current = {
          ...current,
          ...body,
          revision: current.revision + 1,
          recipients: body.recipients.map((r: NotificationSettingsDto['recipients'][number]) => ({
            ...r,
            emailReady: true,
            lineLinked: false,
            pairPending: false,
            pairReceived: false,
          })),
        }
      }
      await route.fulfill({ json: current })
    })
    await page.goto('/?view=recipients')
    await expect(page.getByRole('heading', { name: '通知先 2人' })).toBeVisible()
    await page.getByRole('button', { name: '通知先を追加', exact: true }).click()
    await page.getByRole('textbox', { name: '名前', exact: true }).nth(2).fill('もう1人の共同ホスト')
    await page
      .getByRole('textbox', { name: 'メールアドレス（LINE停止時にも使用）', exact: true })
      .nth(2)
      .fill('cohost@example.test')
    await page.getByRole('combobox', { name: '問い合わせの通知方法' }).nth(2).selectOption('line')
    await page.getByRole('button', { name: '通知先の設定を保存', exact: true }).click()
    await expect(page.getByRole('heading', { name: '通知先 3人' })).toBeVisible()
    expect(writes[0].csrf).toBe(me.csrf)
    expect(writes[0].body).toMatchObject({
      expectedRevision: 2,
      recipients: expect.arrayContaining([
        expect.objectContaining({ name: 'もう1人の共同ホスト', email: 'cohost@example.test', lineEnabled: true }),
      ]),
    })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    if (process.env.NOTIFICATION_SCREENSHOT_DIR) {
      await page.evaluate(() => window.scrollTo(0, 0))
      await page.screenshot({
        path: `${process.env.NOTIFICATION_SCREENSHOT_DIR}/notifications-${viewport.width}.png`,
        fullPage: true,
      })
    }
    await page.getByRole('button', { name: 'この通知先を削除', exact: true }).nth(2).click()
    await page.getByRole('button', { name: '通知先の設定を保存', exact: true }).click()
    await expect(page.getByRole('heading', { name: '通知先 2人' })).toBeVisible()
    await page.getByText('配信用のLINE公式アカウント', { exact: true }).click()
    await expect(page.getByRole('textbox', { name: 'この組織のWebhook URL' })).toHaveValue(
      recipientSettings.lineAccount.webhookUrl,
    )
    expect(await page.locator('input[type=password]').count()).toBe(2)
    await expect(page.locator('input[type=password]').first()).toHaveValue('')
  })
}
test('viewer cannot open recipient configuration or see a tenant webhook or recipient addresses', async ({ page }) => {
  await apiFixture(page, { role: 'viewer' })
  let requested = false
  await page.route('**/api/notifications', route => {
    requested = true
    return route.abort()
  })
  await page.goto('/?view=recipients')
  await expect(page.getByText('通知先の設定はオーナーが行います。')).toBeVisible()
  expect(requested).toBe(false)
  await expect(page.getByRole('textbox', { name: 'メールアドレス（LINE停止時にも使用）' })).toHaveCount(0)
})

test('real unauthenticated Worker displays login and keeps OAuth disabled without configuration', async ({ page }) => {
  const response = await page.goto('/')
  expect(response?.headers()['content-security-policy']).toContain("script-src 'self'")
  await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toBeVisible()
  await expect(page.locator('#sidebar')).toBeHidden()
  const oauth = await page.request.get('/auth/login')
  expect(oauth.status()).toBe(503)
  expect((await oauth.json()).error).toBe('oauth_not_configured')
})
const betaState: BetaMailboxDto = {
  connectionId: '55555555-5555-4555-8555-555555555555',
  revision: 0,
  enabled: false,
  active: false,
  startedAt: null,
  endsAt: null,
  limits: { reads: 100, jev: 400, line: 320 },
  lineLinked: false,
  pairPending: false,
  pairReceived: false,
  lineAvailable: false,
  pairingAvailable: true,
}
async function betaFixture(page: Page, state: BetaMailboxDto = betaState) {
  await apiFixture(page)
  await page.route('**/api/me', route => route.fulfill({ json: { ...me, betaEnabled: true } }))
  await page.route('**/api/connections', route =>
    route.fulfill({
      json: [
        {
          id: state.connectionId,
          email: 'synthetic-host@example.test',
          status: 'active',
          watchExpiresAt: null,
          lastSyncAt: null,
          lastError: null,
        },
      ],
    }),
  )
  await page.route('**/api/beta/mailboxes', route => route.fulfill({ json: [state] }))
}
// Opens a screen from the navigation; on a phone the navigation sits behind the menu button.
async function nav(page: Page, name: string) {
  const toggle = page.getByRole('button', { name: 'メニュー', exact: true })
  if (await toggle.isVisible()) await toggle.click()
  await page.locator('nav').getByRole('button', { name, exact: true }).click()
}
test('requires explicit consent to start a bounded beta mailbox and preserves the service LINE stop', async ({
  page,
}, testInfo) => {
  await betaFixture(page)
  const writes: Record<string, unknown>[] = []
  await page.route('**/api/beta/mailboxes/' + betaState.connectionId, route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: betaState })
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?view=status')
  await expect(
    page.getByText('サービス側でLINE通知を停止しています。連携や受付開始だけでは解除されません。'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'この範囲で新着の受付を開始' }).click()
  expect(writes).toEqual([])
  await page.getByRole('checkbox', { name: '取得範囲・外部AIでの判定・利用上限を確認しました' }).check()
  await page.getByRole('button', { name: 'この範囲で新着の受付を開始' }).click()
  await expect.poll(() => writes.length).toBe(1)
  // The approved alpha conditions; LINE stays within the Official Account's free messages.
  expect(writes[0]).toEqual({
    action: 'start',
    expectedRevision: 0,
    days: 30,
    maxMessages: 2000,
    maxJevCalls: 120,
    consent: true,
  })
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('beta-setup-mobile.png'), fullPage: true })
})
test('opens organization notification settings from the older status URL without a write', async ({ page }) => {
  await betaFixture(page)
  const writes: Record<string, unknown>[] = []
  await page.route('**/api/beta/mailboxes/' + betaState.connectionId, route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: betaState })
  })
  await page.route('**/api/notifications', route => route.fulfill({ json: recipientSettings }))
  // Older links name the status screen "notifications".
  await page.goto('/?view=notifications')
  await expect(page.getByRole('button', { name: '自分のLINEを連携', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '通知先の設定を開く', exact: true }).click()
  await expect(page.getByRole('heading', { name: `通知先 ${recipientSettings.recipients.length}人` })).toBeVisible()
  expect(writes).toEqual([])
})
test('resumes a paused beta period without offering a fresh budget', async ({ page }) => {
  await betaFixture(page, { ...betaState, revision: 3, startedAt: Date.now() - 1000, endsAt: Date.now() + 86400000 })
  const writes: Record<string, unknown>[] = []
  await page.route('**/api/beta/mailboxes/' + betaState.connectionId, route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: betaState })
  })
  await page.goto('/?view=status')
  await expect(page.getByRole('button', { name: 'この範囲で新着の受付を開始' })).toHaveCount(0)
  await page.getByRole('button', { name: '残りの受付枠で再開' }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toEqual({ action: 'resume', expectedRevision: 3 })
})

test('guides first-time setup to the next missing step without a write', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/readiness', route =>
    route.fulfill({
      json: {
        ...readiness,
        steps: readiness.steps.map(s =>
          s.id === 'gmail'
            ? { ...s, status: 'action_required', detail: '問い合わせが届くGmailを接続してください。' }
            : s,
        ),
      },
    }),
  )
  await page.goto('/?view=status')
  await expect(page.getByRole('heading', { name: '利用準備と現在の状態' })).toBeVisible()
  await expect(page.getByText('初期設定：4/5項目を確認済み')).toBeVisible()
  await expect(page.getByText('問い合わせが届くGmailを接続してください。', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Gmail接続を確認', exact: true }).first().click()
  await expect(page.getByRole('heading', { name: 'Gmail接続', exact: true })).toBeVisible()
  expect(writes).toEqual([])
})
test('keeps stopped intake visible despite completed setup and an empty inbox', async ({ page }, testInfo) => {
  const writes = await apiFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await serveInbox(page, [])
  await page.goto('/')
  // The list says first that nothing new is being read, and where to look instead.
  await expect(page.getByRole('alert')).toContainText('受付期間が終了しました')
  await expect(page.getByRole('alert')).toContainText('Airbnbでも確認してください')
  await expect(page.getByText('いま対応する仕事はありません。', { exact: false })).toBeVisible()
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('readiness-mobile.png'), fullPage: true })
  await page.getByRole('button', { name: '受付状況', exact: true }).first().click()
  await expect(page.getByText('初期設定：5/5項目を確認済み')).toBeVisible()
  await expect(page.getByText('新着の取り込み：停止中。', { exact: false })).toBeVisible()
  await expect(page.getByText('LINEへの通知：停止中。', { exact: false })).toBeVisible()
  expect(writes).toEqual([])
})
test('keeps the inbox usable and does not report normal intake when the status fails', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/status', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.goto('/')
  await expect(page.getByText('受付状況を取得できません。新しい問い合わせはAirbnbでも確認してください。')).toBeVisible()
  await expect(page.locator('.inquiry-row')).toHaveCount(2)
  await expect(page.getByText(/新着を受付中/)).toHaveCount(0)
  expect(writes).toEqual([])
})
test('shows AI assessment stopped separately from active intake and LINE review notifications', async ({ page }) => {
  const writes = await apiFixture(page)
  const s: ReadinessDto = {
    ...readiness,
    canReceiveMail: true,
    canNotifyLine: true,
    steps: readiness.steps.map(s =>
      s.id === 'intake' || s.id === 'line'
        ? { ...s, status: 'ready', detail: '受付中です。' }
        : s.id === 'judgment'
          ? { ...s, detail: 'AI判定の上限に達しています。取り込んだ問い合わせは要確認になります。' }
          : s,
    ),
  }
  await page.route('**/api/readiness', route => route.fulfill({ json: s }))
  await page.goto('/?view=status')
  await expect(page.getByText('新着の取り込み：受付中。', { exact: false })).toBeVisible()
  await expect(page.getByText('通常質問の返信案判定：停止中。', { exact: false })).toBeVisible()
  await expect(page.getByText('LINEへの通知：受付中。', { exact: false })).toBeVisible()
  expect(writes).toEqual([])
})
test('does not ask the owner-only readiness API for a viewer', async ({ page }) => {
  await apiFixture(page, { role: 'viewer' })
  let calls = 0
  await page.route('**/api/readiness', route => {
    calls++
    return route.fulfill({ status: 403, json: { error: 'forbidden' } })
  })
  await page.goto('/')
  await expect(page.locator('.inquiry-row')).toHaveCount(2)
  await page.goto('/?view=status')
  await expect(page.getByText('受付期間・通知先・利用上限の変更は組織の管理者（オーナー）が行います。')).toBeVisible()
  expect(calls).toBe(0)
})

test('shows the provided Japanese translation as text beside the full original without sending or executing it', async ({
  page,
}) => {
  const writes = await apiFixture(page, {
    reading: { source: 'provider_translation', text: 'エレベーターはありますか？ <img src=x onerror=alert(1)>' },
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await page.getByText('原文と日本語訳を見る', { exact: true }).click()
  await expect(page.getByRole('heading', { name: '日本語で内容を確認' })).toBeVisible()
  const original = page.getByRole('heading', { name: '日本語で内容を確認' }).locator('..')
  await expect(original.getByText('通知内で自動翻訳と表示された日本語です。', { exact: false })).toBeVisible()
  await expect(
    original.getByText('エレベーターはありますか？ <img src=x onerror=alert(1)>', { exact: true }),
  ).toBeVisible()
  await expect(original.getByRole('heading', { name: '元の通知全文' })).toBeVisible()
  await expect(original.getByText('Wi-Fiは？', { exact: true })).toBeVisible()
  await expect(page.locator('.main img')).toHaveCount(0)
  await expect(page.locator('.main script')).toHaveCount(0)
  expect(writes).toEqual([])
})

test('shows a provisional reply as unanswered, with owner checks and no send action', async ({ page }, testInfo) => {
  const writes = await apiFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const draft = 'Thank you for your message about early check-in. I will check the details and get back to you.'
  await serveInbox(page, [
    {
      ...inbox[0],
      status: 'review',
      reason: 'semantic_risk_or_uncertainty',
      content: {
        ...inbox[0].content!,
        subject: '早期チェックインについて',
        body: 'Can we have early check-in?',
        draft,
        draftSource: 'provisional',
      },
      focus: {
        topic: '早期チェックインについて（仮案）',
        checks: ['早期入室の可否と可能な時刻を確認', '仮案は受付・確認待ちの文面です。質問への回答は未完了です'],
      },
    },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('heading', { name: '確認待ちの仮返信案', exact: true })).toBeVisible()
  await expect(page.getByText('早期入室の可否と可能な時刻を確認', { exact: true })).toBeVisible()
  await expect(reply(page)).toHaveValue(draft)
  await expect(
    page.getByText('判断が必要な内容の可能性があるため、返信案は作っていません', { exact: true }),
  ).toHaveCount(0)
  await expect(page.getByRole('button', { name: /送信/ })).toHaveCount(0)
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('provisional-mobile.png'), fullPage: true })
  expect(writes).toEqual([])
})

// Check geometry and usable controls, rather than a particular CSS implementation.
// Tables and mobile navigation may scroll internally; the whole page must not.
const responsiveSizes = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]
async function noPageOverflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(1)
}
for (const size of responsiveSizes) {
  test(`responsive login ${size.width}x${size.height}`, async ({ page }, testInfo) => {
    await page.setViewportSize(size)
    await page.goto('/?inbox=77777777-7777-4777-8777-777777777777')
    const login = page.locator('.login'),
      link = page.getByRole('link', { name: 'Googleでログイン', exact: true })
    await expect(link).toBeVisible()
    await expect(page.locator('#sidebar')).toBeHidden()
    // Opened from a LINE card: the person learns where they will land after signing in.
    await expect(page.getByText('ログインすると、LINEで開いた問い合わせを表示します。')).toBeVisible()
    const box = await login.boundingBox()
    expect(box!.width).toBeGreaterThanOrEqual(Math.min(480, size.width - 48))
    expect(Math.abs(box!.x + box!.width / 2 - size.width / 2)).toBeLessThan(12)
    await noPageOverflow(page)
    await link.scrollIntoViewIfNeeded()
    const action = await link.boundingBox()
    expect(action!.x).toBeGreaterThanOrEqual(0)
    expect(action!.x + action!.width).toBeLessThanOrEqual(size.width)
    expect(action!.height).toBeGreaterThanOrEqual(44)
    await page.screenshot({ path: testInfo.outputPath('login.png'), fullPage: true })
  })
  test(`responsive inbox, FAQ and audit ${size.width}x${size.height}`, async ({ page }, testInfo) => {
    await page.setViewportSize(size)
    const writes = await apiFixture(page)
    await serveInbox(page, [
      {
        ...inbox[0],
        content: {
          ...inbox[0].content!,
          subject: 'A'.repeat(180),
          body: 'https://example.test/' + 'b'.repeat(300),
        },
      },
    ])
    await page.route('**/api/audit', route =>
      route.fulfill({
        json: [
          {
            id: 'audit',
            tenant_id: me.tenantId,
            created_at: 1000,
            event: 'faq_published',
            result: 'approved',
            actor_id: 'synthetic-' + 'x'.repeat(180),
            faq_revision: 1,
            config_revision: 1,
            facts_revision: 1,
            decision_json: null,
          },
        ],
      }),
    )
    await page.goto('/')
    await expect(page.locator('.inquiry-row')).toHaveCount(1)
    await noPageOverflow(page)
    await page.screenshot({ path: testInfo.outputPath('inbox-list.png'), fullPage: true })
    await openInquiry(page, 'wifi')
    await noPageOverflow(page)
    await reply(page).fill('画面サイズの確認用草案')
    await expect(reply(page)).toHaveValue('画面サイズの確認用草案')
    // Every reply action is a comfortable touch target.
    for (const name of ['返信案をコピー', '対応済みにする', '下書きを保存']) {
      const box = await page.getByRole('button', { name, exact: true }).boundingBox()
      expect(box!.height).toBeGreaterThanOrEqual(44)
    }
    await page.screenshot({ path: testInfo.outputPath('inbox.png'), fullPage: true })
    page.once('dialog', dialog => dialog.accept())
    for (const view of ['物件とFAQ', '監査記録']) {
      await nav(page, view)
      await expect(page.getByRole('heading', { name: view, exact: true })).toBeVisible()
      if (view === '物件とFAQ')
        await expect(page.getByRole('textbox', { name: '承認する返信テンプレート', exact: true })).toBeVisible()
      else await expect(page.locator('table')).toBeVisible()
      await noPageOverflow(page)
      await page.screenshot({
        path: testInfo.outputPath(view === '物件とFAQ' ? 'properties.png' : 'audit.png'),
        fullPage: true,
      })
    }
    expect(writes).toEqual([])
  })
}
test('LINE deep link shows only the referenced inbox item and allows returning to the full inbox', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/inbox/77777777-7777-4777-8777-777777777777', route =>
    route.fulfill({
      json: {
        ...inbox[0],
        id: '77777777-7777-4777-8777-777777777777',
        content: { ...inbox[0].content!, subject: 'LINEから開いた案件' },
      },
    }),
  )
  await page.goto('/?inbox=77777777-7777-4777-8777-777777777777')
  await expect(page.getByText('LINEから開いた案件', { exact: true }).first()).toBeVisible()
  await expect(page.getByText('鍵をなくしました')).toHaveCount(0)
  await page.getByRole('button', { name: '← 仕事の一覧へ' }).click()
  await expect(page.locator('.inquiry-row').filter({ hasText: '鍵をなくしました' })).toBeVisible()
  // The phone's back gesture returns from an inquiry opened from the list.
  await openInquiry(page, 'key')
  await page.goBack()
  await expect(page.locator('.inquiry-row')).toHaveCount(2)
})
const evaluation: InboxEvaluationDto = {
  sourceKey: 'a'.repeat(43),
  revision: 0,
  propertyId: property.id,
  faqRevision: 1,
  preparedDraft: '自動で用意した元の返信案',
  judgmentVersionsMatch: true,
  faqs: [{ faqId: faq.id, language: 'ja', label: 'Wi-Fiは？', preview: '確認済みWi-Fi案内' }],
  saved: null,
}
// The rarely used tools of one inquiry are folded under "その他の操作".
async function moreActions(page: Page) {
  await page.getByText('その他の操作', { exact: true }).click()
}
test('owner labels the original draft without editing, handling or sending the reply', async ({ page }) => {
  const writes = await apiFixture(page)
  let reads = 0
  await page.route('**/api/inbox/wifi/evaluation', route => {
    if (route.request().method() === 'GET') {
      reads++
      return route.fulfill({
        json: {
          ...evaluation,
          revision: reads > 1 ? 1 : 0,
          saved:
            reads > 1
              ? {
                  label: 'faq_answerable',
                  expectedFaqId: faq.id,
                  draftQuality: 'correct',
                  evaluatedAt: 1000,
                  stale: false,
                }
              : null,
        },
      })
    }
    writes.push({
      path: '/api/inbox/wifi/evaluation',
      method: 'PUT',
      body: route.request().postDataJSON(),
      csrf: route.request().headers()['x-csrf-token'],
    })
    return route.fulfill({ json: { saved: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  expect(reads).toBe(0)
  await reply(page).fill('人が書き直した文面')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
  await expect(page.getByText(evaluation.preparedDraft!, { exact: true })).toBeVisible()
  await page.getByLabel('この問い合わせは', { exact: true }).selectOption('faq_answerable')
  await page.getByLabel('完全回答できるFAQ').selectOption(faq.id)
  await page.getByLabel('最初の返信案の品質').selectOption('correct')
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await expect(page.getByText('評価を保存済みです。必要なら変更できます。')).toBeVisible()
  await expect(reply(page)).toHaveValue('人が書き直した文面')
  expect(writes).toEqual([
    {
      path: '/api/inbox/wifi/evaluation',
      method: 'PUT',
      csrf: me.csrf,
      body: {
        sourceKey: evaluation.sourceKey,
        expectedRevision: 0,
        label: 'faq_answerable',
        expectedFaqId: faq.id,
        draftQuality: 'correct',
        reviewSeconds: null,
        replyUsage: { use: 'unrecorded', reason: 'unrecorded', airbnbReply: 'unrecorded' },
      },
    },
  ])
  // Draft-only operation offers no sending control at all.
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
})
for (const width of [390, 1280])
  test(`conversation overview preserves older questions and counts conversations at ${width}px`, async ({
    page,
  }, testInfo) => {
    const writes = await apiFixture(page)
    const items: InboxDto[] = [
      {
        ...inbox[1],
        urgent: false,
        createdAt: 1000,
        conversation: { key: 'same-conversation', mailboxKey: 'a' },
        brief: {
          ...inbox[1].brief!,
          questions: ['ベビーベッドを用意できますか？'],
          unanswered: ['ベビーベッドを用意できますか？'],
          unansweredDetails: [],
        },
      },
      {
        ...inbox[1],
        id: 'later-question',
        urgent: false,
        createdAt: 2000,
        conversation: { key: 'same-conversation', mailboxKey: 'b' },
        brief: {
          ...inbox[1].brief!,
          questions: ['早めに荷物を預けられますか？'],
          unanswered: ['早めに荷物を預けられますか？'],
          unansweredDetails: [],
        },
      },
    ]
    await serveInbox(page, items)
    await page.route('**/api/status', route =>
      route.fulfill({ json: { ...status, inbox: { open: 2, openConversations: 1, urgent: 0, drafts: 0 } } }),
    )
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/')
    await expect(page.locator('.inquiry-row')).toHaveCount(1)
    await expect(page.getByText('この会話で確認すること', { exact: true })).toBeVisible()
    await expect(
      page.locator('.conversation-group .panel').getByText('ベビーベッドを用意できますか？', { exact: true }),
    ).toBeVisible()
    await expect(
      page.locator('.conversation-group .panel').getByText('早めに荷物を預けられますか？', { exact: true }),
    ).toBeVisible()
    await page.getByText('この表示範囲の受信記録2件', { exact: true }).click()
    await expect(page.locator('.record-link')).toHaveCount(2)
    await noPageOverflow(page)
    await page.screenshot({ path: testInfo.outputPath('conversation-overview.png'), fullPage: true })
    await page.goto('/?view=status')
    await expect(page.getByText('1会話', { exact: true })).toBeVisible()
    expect(writes).toEqual([])
  })

for (const width of [375, 390, 1280])
  test(`optional draft-use records save and redisplay without implying quality or send at ${width}px`, async ({
    page,
  }, testInfo) => {
    const writes = await apiFixture(page)
    let current = { ...evaluation }
    await page.route('**/api/inbox/wifi/evaluation', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: current })
      const body = route.request().postDataJSON()
      writes.push({
        path: '/api/inbox/wifi/evaluation',
        method: 'PUT',
        body,
        csrf: route.request().headers()['x-csrf-token'],
      })
      current = {
        ...current,
        revision: current.revision + 1,
        saved: {
          label: body.label,
          expectedFaqId: body.expectedFaqId,
          draftQuality: body.draftQuality,
          evaluatedAt: 1000,
          stale: false,
          reviewSeconds: body.reviewSeconds,
          replyUsage: { ...body.replyUsage, measurement: 'self_report' },
        },
      }
      return route.fulfill({ json: { saved: true } })
    })
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/')
    await openInquiry(page, 'wifi')
    await moreActions(page)
    await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
    const use = page.getByLabel('初回案を使いましたか', { exact: true })
    const actual = page.getByLabel('Airbnbでの実返信（自己申告）', { exact: true })
    const effort = page.getByLabel('確認・修正に実際にかかった時間（秒・任意）', { exact: true })
    for (const [value, reply, seconds] of [
      ['unchanged', 'not_replied', '1'],
      ['edited', 'replied', '10800'],
      ['not_used', 'replied', ''],
      ['unrecorded', 'unrecorded', ''],
    ] as const) {
      await use.selectOption(value)
      await actual.selectOption(reply)
      await effort.fill(seconds)
      await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
      await expect(page.getByText('評価を保存済みです。必要なら変更できます。')).toBeVisible()
      await expect(use).toHaveValue(value)
      await expect(actual).toHaveValue(reply)
      await expect(effort).toHaveValue(seconds)
      await expect(page.getByLabel('最初の返信案の品質')).toHaveValue('unknown')
    }
    expect(writes).toHaveLength(4)
    expect(writes.every(x => x.path.endsWith('/evaluation'))).toBe(true)
    await expect(
      page.getByText('本人の申告として記録します。送信記録の確認や「対応済み」の操作とは別です。'),
    ).toBeVisible()
    await effort.fill('0')
    await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
    await expect(effort).toBeFocused()
    await expect(
      page.getByText('実作業時間は1〜10800の整数で入力してください。未計測なら空欄にしてください。'),
    ).toBeVisible()
    expect(writes).toHaveLength(4)
    await effort.fill('')
    await noPageOverflow(page)
    await page.screenshot({ path: testInfo.outputPath('optional-usage.png'), fullPage: true })
  })
test('usage save freezes its snapshot, retains failed and conflicted input, and requires latest source confirmation', async ({
  page,
}, testInfo) => {
  await apiFixture(page)
  let phase = 0,
    puts = 0,
    release!: () => void,
    arrived!: () => void
  const requested = new Promise<void>(r => {
    arrived = r
  })
  const gate = new Promise<void>(r => {
    release = r
  })
  const payloads: Record<string, unknown>[] = []
  await page.route('**/api/inbox/wifi/evaluation', async route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json:
          phase < 2
            ? evaluation
            : {
                ...evaluation,
                sourceKey: 'b'.repeat(43),
                revision: 2,
                faqRevision: 2,
                preparedDraft: '更新された初回の返信案',
                judgmentVersionsMatch: false,
                saved: {
                  label: 'faq_answerable',
                  expectedFaqId: faq.id,
                  draftQuality: 'incorrect',
                  evaluatedAt: 1000,
                  stale: false,
                  reviewSeconds: 95,
                  replyUsage: {
                    use: 'not_used',
                    reason: 'other_reply',
                    airbnbReply: 'replied',
                    measurement: 'self_report',
                  },
                },
              },
      })
    puts++
    payloads.push(route.request().postDataJSON())
    if (puts === 1) {
      arrived()
      await gate
      return route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } })
    }
    if (puts === 2) {
      phase = 2
      return route.fulfill({ status: 409, json: { error: 'evaluation_stale' } })
    }
    return route.fulfill({ json: { saved: true } })
  })
  await page.setViewportSize({ width: 390, height: 900 })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
  const use = page.getByLabel('初回案を使いましたか', { exact: true })
  const effort = page.getByLabel('確認・修正に実際にかかった時間（秒・任意）', { exact: true })
  await use.selectOption('edited')
  await effort.fill('42')
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await requested
  await expect(use).toBeDisabled()
  await expect(effort).toBeDisabled()
  await expect(page.getByRole('button', { name: '保存中…', exact: true })).toBeDisabled()
  release()
  await expect(page.getByText('保存できませんでした。入力は残っています。')).toBeVisible()
  await expect(use).toHaveValue('edited')
  await expect(effort).toHaveValue('42')
  await expect(use).toBeEnabled()
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await expect(page.getByText('内容または他の人の記録が更新されています。入力は保存していません。')).toBeVisible()
  await expect(use).toHaveValue('edited')
  await expect(effort).toHaveValue('42')
  await expect(page.getByRole('button', { name: '評価・利用記録を保存', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: '最新の内容を確認', exact: true }).click()
  await expect(page.getByText('更新された初回の返信案', { exact: true })).toBeVisible()
  await expect(page.getByText('理由（保存値）：別の文面で対応・既に返信済み', { exact: true })).toBeVisible()
  await expect(page.getByText('実作業時間（自己申告・保存値）：95秒', { exact: true })).toBeVisible()
  await expect(page.getByText('完全回答できるFAQ（保存値）：Wi-Fiは？（ja / wifi_ja）', { exact: true })).toBeVisible()
  await expect(page.getByText('保存記録の対象：現在の初回案です。', { exact: true })).toBeVisible()
  await expect(
    page.getByText('判定時と現在の物件・FAQの版が一致しません。当時のAI精度の集計対象外です。', { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByText(
      '現在の分類：登録済みFAQだけで完全に答えられる / 品質：誤り・不足あり / 利用：使用しなかった / 実返信：Airbnbで返信した',
      { exact: true },
    ),
  ).toBeVisible()
  await page.getByRole('button', { name: 'この内容で入力の保存を再開', exact: true }).click()
  expect(puts).toBe(2)
  await expect(page.getByText('最新の内容を確認してください。', { exact: true })).toBeVisible()
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('usage-conflict.png'), fullPage: true })
  await page.getByLabel('最新の初回案と保存記録を確認しました', { exact: true }).check()
  await page.getByRole('button', { name: 'この内容で入力の保存を再開', exact: true }).click()
  await expect(use).toHaveValue('edited')
  await expect(effort).toHaveValue('42')
  await expect(page.getByText('更新された初回の返信案', { exact: true })).toBeVisible()
  await page.getByLabel('この問い合わせは', { exact: true }).selectOption('faq_answerable')
  await page.getByLabel('完全回答できるFAQ', { exact: true }).selectOption(faq.id)
  await expect(page.getByText('現行FAQ版 2。部分回答になるFAQは選ばないでください。', { exact: true })).toBeVisible()
  await expect(page.getByText('現行FAQ版 1。部分回答になるFAQは選ばないでください。', { exact: true })).toHaveCount(0)
  await expect(
    page.getByText(
      '最初の判定時と現在の物件・FAQの版が一致しません。現行FAQで記録しますが、当時のAI精度には数えません。',
      { exact: true },
    ),
  ).toBeVisible()
  await noPageOverflow(page)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: testInfo.outputPath('usage-after-source-refresh.png'), fullPage: true })
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await expect.poll(() => puts).toBe(3)
  expect(payloads[2]).toMatchObject({
    sourceKey: 'b'.repeat(43),
    expectedRevision: 2,
    reviewSeconds: 42,
    replyUsage: { use: 'edited' },
  })
})
test('confirmed source refresh removes obsolete stale and version notices from the normal form', async ({ page }) => {
  await apiFixture(page)
  let reads = 0
  await page.route('**/api/inbox/wifi/evaluation', route => {
    if (route.request().method() === 'PUT') return route.fulfill({ status: 409, json: { error: 'evaluation_stale' } })
    reads++
    return route.fulfill({
      json:
        reads === 1
          ? {
              ...evaluation,
              judgmentVersionsMatch: false,
              saved: { label: 'unknown', expectedFaqId: null, draftQuality: 'unknown', stale: true, evaluatedAt: 1000 },
            }
          : { ...evaluation, sourceKey: 'c'.repeat(43), faqRevision: 3 },
    })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
  await page.getByLabel('初回案を使いましたか').selectOption('edited')
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await page.getByRole('button', { name: '最新の内容を確認', exact: true }).click()
  await expect(page.getByText('現在の保存記録はありません。', { exact: true })).toBeVisible()
  await page.getByLabel('最新の初回案と保存記録を確認しました').check()
  await page.getByRole('button', { name: 'この内容で入力の保存を再開', exact: true }).click()
  await expect(
    page.getByText('以前の内容に対する記録です。利用状況は現在の初回案へ引き継いでいません。', { exact: true }),
  ).toBeHidden()
  await expect(
    page.getByText('物件情報や判定が変わったため、以前の評価を見直してください。', { exact: true }),
  ).toBeHidden()
  await expect(
    page.getByText(
      '最初の判定時と現在の物件・FAQの版が一致しません。現行FAQで記録しますが、当時のAI精度には数えません。',
      { exact: true },
    ),
  ).toBeHidden()
  await page.getByLabel('この問い合わせは', { exact: true }).selectOption('faq_answerable')
  await expect(page.getByText('現行FAQ版 3。部分回答になるFAQは選ばないでください。', { exact: true })).toBeVisible()
  await expect(page.getByLabel('初回案を使いましたか')).toHaveValue('edited')
})
test('missing initial draft disables use claims but accepts not-used and replied without a forced FAQ evaluation', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  await page.route('**/api/inbox/wifi/evaluation', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { ...evaluation, preparedDraft: null } })
    writes.push({ path: '/api/inbox/wifi/evaluation', method: 'PUT', body: route.request().postDataJSON(), csrf: '' })
    return route.fulfill({ json: { saved: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
  await expect(page.getByLabel('初回案を使いましたか').locator('option[value=unchanged]')).toBeDisabled()
  await expect(page.getByLabel('初回案を使いましたか').locator('option[value=edited]')).toBeDisabled()
  await expect(page.getByText('初回案がないため、使用した案としては記録できません。')).toBeVisible()
  await page.getByLabel('初回案を使いましたか').selectOption('not_used')
  await page.getByLabel('Airbnbでの実返信（自己申告）').selectOption('replied')
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].body).toMatchObject({
    label: 'unknown',
    draftQuality: 'unknown',
    replyUsage: { use: 'not_used', airbnbReply: 'replied' },
  })
})
test('unsaved optional usage survives folding and cancelled navigation without requiring a record to reply', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  await page.route('**/api/inbox/wifi/evaluation', route => route.fulfill({ json: evaluation }))
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
  await page.getByLabel('初回案を使いましたか').selectOption('not_used')
  await moreActions(page)
  await moreActions(page)
  await expect(page.getByLabel('初回案を使いましたか')).toHaveValue('not_used')
  page.once('dialog', dialog => dialog.dismiss())
  await nav(page, '使い方')
  await expect(page.getByLabel('初回案を使いましたか')).toHaveValue('not_used')
  page.once('dialog', dialog => dialog.accept())
  await nav(page, '使い方')
  await expect(page.getByRole('heading', { name: '使い方', exact: true })).toBeVisible()
  expect(writes).toEqual([])
})
for (const width of [375, 390, 1280])
  test(`work counts and usage summary keep their distinct scopes at ${width}px`, async ({ page }, testInfo) => {
    const writes = await apiFixture(page)
    await page.route('**/api/status', route =>
      route.fulfill({ json: { ...status, inbox: { open: 1, urgent: 0, drafts: 1, nonQuestion: 4 } } }),
    )
    await page.route('**/api/inbox-metrics', route =>
      route.fulfill({
        json: {
          ...metrics,
          counts: { ...metrics.counts, received: 5, handled: 0, open: 1, overdue: 1, nonQuestion: 4 },
        },
      }),
    )
    await page.route('**/api/evaluation-summary', route =>
      route.fulfill({
        json: {
          ...summary,
          usage: {
            sample: 3,
            use: { unrecorded: 1, unchanged: 0, edited: 1, not_used: 1 },
            airbnbReply: { unrecorded: 1, not_replied: 0, replied: 2 },
            measurement: 'self_report',
          },
        },
      }),
    )
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/?view=status')
    await expect(page.getByText('受信記録 5件 / LINE通知 5件 / 対応済みの記録 0件 / 未完了の記録 1件')).toBeVisible()
    await expect(page.getByText('返信不要の記録 4件', { exact: true })).toBeVisible()
    await expect(
      page.getByText('保存期間内の仕事と連絡記録です。返信案の準備状態は正しい完全回答の件数ではありません。'),
    ).toBeVisible()
    await page.getByRole('button', { name: '返信案の評価を集計', exact: true }).click()
    await expect(
      page.getByText(
        '利用記録（今回の対象3件）：そのまま使用 0件 / 修正して使用 1件 / 使用しなかった 1件 / 未確認・未記録 1件',
      ),
    ).toBeVisible()
    await expect(
      page.getByText('実返信の自己申告（今回の対象3件）：返信した 2件 / まだ返信していない 0件 / 未確認・未記録 1件'),
    ).toBeVisible()
    await expect(
      page.getByText(
        '本人の記録であり、Airbnbの送信証拠ではありません。初回案が未記録でも、有効な利用・実返信の記録は含めます。',
      ),
    ).toBeVisible()
    await noPageOverflow(page)
    await page.screenshot({ path: testInfo.outputPath('work-and-usage-summary.png'), fullPage: true })
    expect(writes).toEqual([])
  })
test('missing and stale evaluations are explicit and do not default to an answerable FAQ', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/inbox/wifi/evaluation', route =>
    route.fulfill({
      json: {
        ...evaluation,
        preparedDraft: '',
        judgmentVersionsMatch: false,
        revision: 1,
        saved: {
          label: 'faq_answerable',
          expectedFaqId: faq.id,
          draftQuality: 'correct',
          evaluatedAt: 1000,
          stale: true,
        },
      },
    }),
  )
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価' }).click()
  await expect(page.getByText('物件情報や判定が変わったため、以前の評価を見直してください。')).toBeVisible()
  await expect(page.getByText('返信案は用意されていませんでした。')).toBeVisible()
  await expect(
    page.getByText(
      '最初の判定時と現在の物件・FAQの版が一致しません。現行FAQで記録しますが、当時のAI精度には数えません。',
    ),
  ).toBeVisible()
  await expect(page.getByLabel('この問い合わせは', { exact: true })).toHaveValue('unknown')
  await expect(page.getByLabel('最初の返信案の品質')).toHaveValue('no_draft')
  await expect(page.getByLabel('完全回答できるFAQ')).toBeHidden()
})
test('late evaluation response cannot reopen an inbox panel after navigation', async ({ page }) => {
  await apiFixture(page)
  let release!: () => void, arrived!: () => void
  const gate = new Promise<void>(r => {
      release = r
    }),
    requested = new Promise<void>(r => {
      arrived = r
    })
  await page.route('**/api/inbox/wifi/evaluation', async route => {
    arrived()
    await gate
    return route.fulfill({ json: evaluation })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価' }).click()
  await requested
  await nav(page, '使い方')
  release()
  await expect(page.getByRole('heading', { name: '使い方', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '問い合わせと最初の返信案を評価' })).toHaveCount(0)
})
test('reviewers and viewers are not offered owner ground truth controls', async ({ page }) => {
  for (const role of ['reviewer', 'viewer'] as const) {
    await apiFixture(page, { role })
    await page.goto('/')
    await openInquiry(page, 'wifi')
    await expect(page.getByText('Wi-Fiについて', { exact: true }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: 'この問い合わせを評価' })).toHaveCount(0)
  }
})
const summary: EvaluationSummaryDto = {
  days: 30,
  since: 1000,
  sampleLimit: 50,
  retained: 10,
  labeled: 9,
  inspected: 9,
  truncated: false,
  excluded: { stale: 1, versionsChanged: 1, unmeasured: 1, unreadable: 0 },
  labels: { faq_answerable: 3, faq_missing: 0, human_required: 1, not_question: 1, unknown: 1 },
  faqDrafts: { eligible: 3, correct: 1, incorrect: 1, none: 1, unrated: 0 },
  nonFaqWithDraft: 1,
}
test('quality summary is on demand and exposes its denominator and excluded labels', async ({ page }) => {
  const writes = await apiFixture(page)
  let reads = 0
  await page.route('**/api/evaluation-summary', route => {
    reads++
    return route.fulfill({ json: summary })
  })
  await page.goto('/?view=status')
  expect(reads).toBe(0)
  await page.getByRole('button', { name: '返信案の評価を集計', exact: true }).click()
  await expect(
    page.getByText('FAQで完答でき、品質も評価した案件 3件のうち、そのまま使える返信案 1件（33%）'),
  ).toBeVisible()
  await expect(
    page.getByText(
      '品質評価の集計対象外: 内容・判定の変更 1件 / 判定時とFAQの版が不一致 1件 / 初回案の記録なし 1件 / 読み取り失敗 0件',
    ),
  ).toBeVisible()
  expect(reads).toBe(1)
  expect(writes).toEqual([])
})
test('no evaluated FAQ is unknown quality, rather than zero-percent accuracy', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/evaluation-summary', route =>
    route.fulfill({
      json: {
        ...summary,
        labeled: 0,
        inspected: 0,
        faqDrafts: { eligible: 0, correct: 0, incorrect: 0, none: 0, unrated: 0 },
      },
    }),
  )
  await page.goto('/?view=status')
  await page.getByRole('button', { name: '返信案の評価を集計' }).click()
  await expect(page.getByText('まだ品質を判定できるFAQ案件の評価がありません。')).toBeVisible()
  await expect(page.getByText(/そのまま使える返信案.*0%/)).toHaveCount(0)
})
test('a capped quality summary explicitly names its partial sample', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/evaluation-summary', route =>
    route.fulfill({ json: { ...summary, labeled: 51, inspected: 50, truncated: true } }),
  )
  await page.goto('/?view=status')
  await page.getByRole('button', { name: '返信案の評価を集計' }).click()
  await expect(page.getByText('最近評価した50件だけの集計です。すべての評価を含みません。')).toBeVisible()
})
// A deadline in another year read like a past date of this year ("11/24 02:31" for 2036, seen on 2026-12-02).
test('shows the year of an intake deadline that is not in this year', async ({ page }) => {
  await apiFixture(page)
  const endsAt = Date.UTC(2036, 5, 15, 3, 0)
  await page.route('**/api/status', route =>
    route.fulfill({
      json: {
        checkedAt: Date.now(),
        intake: 'partial',
        endsAt,
        mailboxCounts: { active: 2, total: 3 },
        gmail: 'ok',
        line: 'active',
        inbox: { open: 0, urgent: 0, drafts: 0 },
      },
    }),
  )
  await page.goto('/?view=status')
  await expect(page.getByText(/^次の受付期限 2036\/6\/15 12:00（あと\d+日）$/)).toBeVisible()
  await expect(page.getByText(/^確認時刻 \d{1,2}\/\d{1,2} \d{2}:\d{2}（日本時間）$/)).toBeVisible()
})
test('shows partial intake and separates LINE and email delivery outcomes', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/status', route =>
    route.fulfill({
      json: {
        checkedAt: 1792000000000,
        intake: 'partial',
        mailboxCounts: { active: 1, total: 2 },
        gmail: 'ok',
        line: 'active',
        inbox: { open: 0, urgent: 0, drafts: 0 },
      },
    }),
  )
  await page.route('**/api/live-review', route =>
    route.fulfill({
      json: {
        enabled: true,
        active: true,
        lineEnabled: true,
        after: 1000,
        before: 1792000000000,
        limits: { reads: 10, jev: 20, line: 10 },
        usage: { reads: 2, jev: 3, line: 2 },
        notifications: { pending: 1, accepted: 0, failed: 0 },
        followUps: { pending: 0, accepted: 0, failed: 0 },
        emailNotifications: { pending: 0, accepted: 3, failed: 0 },
        emailFollowUps: { pending: 0, accepted: 1, failed: 1 },
        unassignedNotifications: 1,
        lineFallbackToEmail: 2,
        lineCancelledBeforeAttempt: 1,
      },
    }),
  )
  await page.goto('/?view=status')
  await expect(page.getByText('一部停止中', { exact: true })).toBeVisible()
  await expect(page.getByText('新着を取り込めるGmail 1/2件')).toBeVisible()
  await nav(page, 'Gmail接続')
  await expect(page.getByText('受付中・メール返信は停止しています。')).toBeVisible()
  await expect(page.getByText('本文取得 2/10回 / AI判定 3/20試行')).toBeVisible()
  await expect(page.getByText('LINE API受付済み 0件 / 配信待ち 1件 / 失敗 0件')).toBeVisible()
  await expect(page.getByText('メール配信サービス受付済み 3件 / 配信待ち 0件 / 失敗 0件')).toBeVisible()
  await expect(
    page.getByText('メール受付済みのうちLINEの代替と記録されたもの 2件 / LINE試行前の中止 1件 / 経路確定待ち 1件'),
  ).toBeVisible()
  await expect(page.getByText('メールの追加連絡 受付済み 1件 / 配信待ち 0件 / 失敗 1件')).toBeVisible()
  expect(writes).toEqual([])
})

test('exhausted mail intake visibly directs the owner to Gmail regardless of legacy LINE counters', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  await page.route('**/api/live-review', route =>
    route.fulfill({
      json: {
        enabled: true,
        active: false,
        lineEnabled: true,
        after: 1000,
        before: 1793000000000,
        limits: { reads: 20, jev: 20, line: 22 },
        usage: { reads: 20, jev: 2, line: 22 },
        notifications: { pending: 0, accepted: 20, failed: 0 },
        followUps: { pending: 0, accepted: 2, failed: 0 },
        quotaNotice: 'failed',
      },
    }),
  )
  await page.goto('/?view=status')
  // An exhausted limit opens the folded details by itself.
  await expect(page.getByRole('alert')).toContainText('本文取得の上限に達しています')
  await expect(page.getByRole('alert')).toContainText('GmailかAirbnbで直接確認してください')
  await expect(page.getByText('本文取得の残り 0回')).toBeVisible()
  await expect(page.getByText('上限のLINE通知', { exact: false })).toHaveCount(0)
  expect(writes).toEqual([])
})
test('shows the account-wide LINE usage and hides exhausted historical mailbox counters', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/live-review', route =>
    route.fulfill({
      json: {
        enabled: true,
        active: true,
        lineEnabled: true,
        lineCountsRetries: true,
        after: 1000,
        before: 1793000000000,
        limits: { reads: 10, jev: 20, line: 12 },
        usage: { reads: 1, jev: 2, line: 12 },
        notifications: { pending: 0, accepted: 1, failed: 0 },
        followUps: { pending: 0, accepted: 0, failed: 0 },
      },
    }),
  )
  await page.route('**/api/status', route =>
    route.fulfill({ json: { ...status, line: 'active', lineMonth: { used: 90, limit: 200 } } }),
  )
  await page.goto('/?view=status')
  await expect(page.getByText('90 / 200通')).toBeVisible()
  await page.getByText('利用上限とLINE通知の詳細', { exact: true }).click()
  await expect(page.getByText('本文取得 1/10回 / AI判定 2/20試行')).toBeVisible()
  await expect(page.getByText('本文取得の残り 9回')).toBeVisible()
  await expect(page.getByText('LINEの残り', { exact: false })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('shows the monthly LINE stop without suggesting guest email sending', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/live-review', route =>
    route.fulfill({
      json: {
        enabled: true,
        active: true,
        lineEnabled: true,
        after: 1000,
        before: 1793000000000,
        limits: { reads: 20, jev: 20, line: 22 },
        usage: { reads: 19, jev: 2, line: 21 },
        notifications: { pending: 0, accepted: 20, failed: 0 },
        followUps: { pending: 0, accepted: 0, failed: 0 },
        quotaNotice: 'pending',
      },
    }),
  )
  await page.route('**/api/status', route =>
    route.fulfill({ json: { ...status, line: 'limit_reached', lineMonth: { used: 180, limit: 200 } } }),
  )
  await page.goto('/?view=status')
  await expect(page.getByText('今月のLINE通知枠に達しました', { exact: true })).toBeVisible()
  await expect(page.getByText('180 / 200通')).toBeVisible()
  await expect(page.getByText('上限のLINE通知', { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
  expect(writes).toEqual([])
})
test('shows whether intake is running and until when, and the account-wide LINE count to the owner', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  const active: StatusDto = {
    ...status,
    intake: 'active',
    endsAt: Date.now() + 3 * 86400000 - 3600000,
    line: 'active',
    lineMonth: { used: 190, limit: 200 },
  }
  await page.route('**/api/status', route => route.fulfill({ json: active }))
  await page.goto('/')
  await expect(page.getByText(/新着を受付中 ・ .*まで（あと3日）/)).toBeVisible()
  await page.goto('/?view=status')
  await expect(page.getByText('受付中', { exact: true })).toBeVisible()
  await expect(page.getByText('3 / 30件')).toBeVisible()
  await expect(page.getByText('LINE公式アカウントの今月の送信')).toBeVisible()
  await expect(page.getByText('190 / 200通')).toBeVisible()
  expect(writes).toEqual([])
})

test('Wi-Fi service review provides a human checklist without generating or sending a reply', async ({ page }) => {
  const writes = await apiFixture(page)
  await serveInbox(page, [
    { ...inbox[0], status: 'review', reason: 'wifi_service_issue', content: { ...inbox[0].content!, draft: '' } },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('heading', { name: 'Wi-Fi障害の確認手順' })).toBeVisible()
  await expect(
    page.getByText(
      '機器が確認できるまで、電源の抜き差し・初期化をゲストに案内しません。パスワードや個人情報は求めません。',
    ),
  ).toBeVisible()
  await expect(reply(page)).toHaveValue('')
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('names what the inquiry is about and what to decide as plain text', async ({ page }) => {
  const writes = await apiFixture(page)
  const hostile = '<img src=x onerror="window.compromised=true">'
  await serveInbox(page, [
    {
      ...inbox[0],
      status: 'review',
      reason: 'semantic_risk_or_uncertainty',
      content: { ...inbox[0].content!, draft: '' },
      focus: { topic: 'Wi-Fiについての問い合わせ', checks: ['日時・予約変更の判断が必要', hostile] },
    },
    { ...inbox[1], focus: null },
  ])
  await page.goto('/')
  await expect(page.locator('.inquiry-row').filter({ hasText: 'Wi-Fiについての問い合わせ' })).toBeVisible()
  await openInquiry(page, 'wifi')
  await expect(page.getByText('Wi-Fiについての問い合わせ', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '残る質問・対応' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '確認する点' })).toBeVisible()
  const decide = page.locator('section.card').filter({ has: page.getByRole('heading', { name: '残る質問・対応' }) })
  await expect(decide.getByRole('listitem')).toHaveText(['日時・予約変更の判断が必要', hostile])
  await expect(page.locator('.main img')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { compromised?: boolean }).compromised)).toBeUndefined()
  expect(writes).toEqual([])
})

test('draft-only prioritizes emergencies and cannot submit a reply', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '対応する仕事', exact: true })).toBeVisible()
  await expect(page.locator('.inquiry-row').first()).toContainText('鍵をなくしました')
  await expect(page.locator('.inquiry-row').first()).toContainText('至急')
  await openInquiry(page, 'key')
  await expect(reply(page)).toHaveValue('')
  await expect(page.getByText('緊急・安全・入室などの問題が疑われます。', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
  expect(writes).toEqual([])
})

test('CSV import only previews; explicit approval sends current revision and CSRF', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.goto('/')
  await nav(page, '物件とFAQ')
  await page.getByLabel('SheetsからダウンロードしたCSVを取り込む').setInputFiles({
    name: 'faq.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'id,language,category,patterns,template,auto_send_ok\nimported,ja,wifi,Wi-Fiは？,CSV未承認テンプレート,true',
    ),
  })
  await expect(page.getByLabel('承認する返信テンプレート')).toHaveValue('CSV未承認テンプレート')
  await expect(page.getByLabel('このFAQに自動送信を許可する')).not.toBeChecked()
  await page.getByRole('button', { name: 'FAQを承認して公開' }).click()
  await expect(page.locator('#notice')).toContainText('FAQを確認してチェックを入れてください。')
  expect(writes.filter(w => w.path.endsWith('/faqs'))).toEqual([])
  await page.getByLabel('全てのテンプレートと自動送信許可を確認しました。').check()
  await page.getByRole('button', { name: 'FAQを承認して公開' }).click()
  await expect.poll(() => writes.filter(w => w.path.endsWith('/faqs')).length).toBe(1)
  expect(writes.find(w => w.path.endsWith('/faqs'))).toMatchObject({
    method: 'PUT',
    csrf: me.csrf,
    body: { approved: true, expectedConfigRevision: 1, faqs: [{ id: 'imported', autoSendOk: false }] },
  })
})

test('saves a draft while sending is disabled and keeps it after reopening the inbox', async ({ page }) => {
  const writes = await apiFixture(page)
  let saved = ''
  await serveInbox(page, () => (saved ? [{ ...inbox[0], content: { ...inbox[0].content!, draft: saved } }] : inbox))
  await page.route('**/api/inbox/wifi/draft', route => {
    const request = route.request()
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe(me.csrf)
    expect(Object.keys(request.postDataJSON())).toEqual(['body'])
    saved = request.postDataJSON().body
    return route.fulfill({ json: { updated: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await reply(page).fill('保存する下書き')
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click()
  await expect.poll(() => saved).toBe('保存する下書き')
  await expect(page.locator('#notice')).toContainText('下書きを保存しました。まだ未対応のままです。')
  await nav(page, 'Gmail接続')
  await nav(page, '対応する仕事')
  await openInquiry(page, 'wifi')
  await expect(reply(page)).toHaveValue('保存する下書き')
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
  expect(writes.filter(w => w.path.endsWith('/approve'))).toEqual([])
})

test('viewer cannot edit facts, publish FAQ, bind a thread, or send', async ({ page }) => {
  const writes = await apiFixture(page, { role: 'viewer' })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '物件を確認して返信案を判定' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '対応済みにする' })).toHaveCount(0)
  await expect(reply(page)).toBeDisabled()
  await nav(page, '物件とFAQ')
  await expect(page.getByLabel('Wi-Fiネットワーク名')).toBeDisabled()
  await expect(page.getByLabel('承認する返信テンプレート')).toBeDisabled()
  await expect(page.getByRole('button', { name: 'FAQを承認して公開' })).toHaveCount(0)
  // Owner settings are not offered to other members.
  for (const hidden of ['Gmail接続', '監査記録', 'はじめる・設定確認'])
    await expect(page.locator('nav').getByRole('button', { name: hidden, exact: true })).toBeHidden()
  expect(writes).toEqual([])
})

test('selects an approved FAQ, saves only a review draft, and preserves later navigation during a delayed selection', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  let saved = '',
    release!: () => void
  const delayed = new Promise<void>(resolve => {
    release = resolve
  })
  await page.route('**/api/inbox/wifi/templates', async route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        json: {
          propertyId: property.id,
          configRevision: 1,
          factsRevision: 1,
          faqRevision: 1,
          humanReviewRequired: true,
          templates: [{ faqId: 'wifi_ja', language: 'ja', label: 'Wi-Fiの案内', preview: '確認済みのWi-Fi案内' }],
        },
      })
    expect(route.request().postDataJSON()).toEqual({ faqId: 'wifi_ja', expectedConfigRevision: 1 })
    saved = '確認済みのWi-Fi案内'
    await delayed
    return route.fulfill({ json: { updated: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: '承認済みFAQを選ぶ', exact: true }).click()
  await expect(
    page.getByText('AIによる安全判定は未実施です。問い合わせ全体への回答になっているか、人が確認してください。'),
  ).toBeVisible()
  await expect(page.getByText('確認済みのWi-Fi案内', { exact: true })).toBeVisible()
  const pending = page.waitForRequest(r => new URL(r.url()).pathname.endsWith('/templates') && r.method() === 'POST')
  await page.getByRole('button', { name: 'このFAQで返信案を保存', exact: true }).click()
  await pending
  await nav(page, 'Gmail接続')
  const done = page.waitForResponse(
    r => new URL(r.url()).pathname.endsWith('/templates') && r.request().method() === 'POST',
  )
  release()
  await done
  await expect(page.getByRole('heading', { name: 'Gmail接続', exact: true })).toBeVisible()
  expect(saved).toBe('確認済みのWi-Fi案内')
  expect(writes.filter(w => w.path.endsWith('/approve'))).toEqual([])
})

test('keeps the connection list usable if operations monitoring fails, and explains reconnection', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/operations', route =>
    route.fulfill({ status: 503, json: { error: 'operations_unavailable' } }),
  )
  await page.route('**/api/connections', route =>
    route.fulfill({
      json: [
        {
          id: 'expired',
          email: 'host@example.test',
          status: 'reconnect_required',
          lastSyncAt: 1000,
          lastError: 'invalid_grant',
          watchExpiresAt: null,
        },
      ],
    }),
  )
  await page.goto('/')
  await nav(page, 'Gmail接続')
  await expect(page.getByRole('heading', { name: 'host@example.test' })).toBeVisible()
  await expect(page.getByText('運用状態を取得できません。接続一覧を確認し、後で更新してください。')).toBeVisible()
  await expect(page.getByRole('button', { name: 'このGmailを再接続', exact: true })).toBeVisible()
  await expect(
    page.getByText('元のGoogleアカウントを選んで接続を許可し直してください。保存済みの返信案は送信されません。'),
  ).toBeVisible()
})

test('mail markup is displayed as text and never becomes active DOM', async ({ page }) => {
  await apiFixture(page, { hostile: true })
  await page.goto('/')
  await expect(page.locator('.inquiry-row').filter({ hasText: '<img src=x onerror=alert(1)>' })).toBeVisible()
  await openInquiry(page, 'wifi')
  await expect(page.getByText('<img src=x onerror=alert(1)>', { exact: true }).first()).toBeVisible()
  await page.getByText('メールの本文を見る', { exact: true }).click()
  await expect(page.getByText('<script>window.compromised=true</script>', { exact: true })).toBeVisible()
  await expect(page.locator('.main img, .main script, .main b')).toHaveCount(0)
  await expect(reply(page)).toHaveValue('<b>文字列の返信</b>')
  expect(await page.evaluate(() => (window as unknown as { compromised?: boolean }).compromised)).toBeUndefined()
})

test('a rejected human approval remains reviewable and never supplies a recipient', async ({ page }) => {
  const writes = await apiFixture(page, { send: true, rejectApproval: true })
  page.on('dialog', dialog => dialog.accept())
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await page.getByRole('button', { name: '確認して元スレッドへ送信' }).click()
  await expect(page.locator('#notice')).toContainText('thread_changed')
  await expect(reply(page)).toBeVisible()
  expect(writes).toEqual([
    {
      path: '/api/inbox/wifi/approve',
      method: 'POST',
      csrf: me.csrf,
      body: { body: 'Wi-Fi: Synthetic Guest', confirm: true },
    },
  ])
})

test('an old audit response cannot appear after navigating back to the inbox', async ({ page }) => {
  let release!: () => void
  const delay = new Promise<void>(resolve => {
    release = resolve
  })
  await apiFixture(page, { auditDelay: delay })
  await page.goto('/')
  const requested = page.waitForRequest('**/api/audit')
  await nav(page, '監査記録')
  await requested
  await nav(page, '対応する仕事')
  await expect(page.locator('.inquiry-row')).toHaveCount(2)
  const delivered = page.waitForResponse('**/api/audit')
  release()
  await delivered
  // Wait for the delayed request and its DOM continuation, without an arbitrary sleep.
  await page.waitForLoadState('networkidle')
  await expect(page.locator('#app table')).toHaveCount(0)
  await expect(page.locator('#app')).not.toContainText('faq_published')
})

for (const action of ['disconnect', 'add member', 'remove member', 'create property'] as const) {
  test(`a delayed ${action} completion preserves the user's newer screen`, async ({ page }) => {
    await apiFixture(page)
    let release!: () => void
    const delay = new Promise<void>(resolve => {
      release = resolve
    })
    const mutation =
      action === 'disconnect'
        ? '/api/connections/synthetic-connection/disconnect'
        : action === 'remove member'
          ? '/api/members/synthetic-reviewer'
          : action === 'add member'
            ? '/api/members'
            : '/api/properties'
    await page.route('**/api/**', async route => {
      const request = route.request(),
        path = new URL(request.url()).pathname
      if (path === mutation && request.method() !== 'GET') {
        await delay
        return route.fulfill({ json: { changed: true } })
      }
      if (path === '/api/connections')
        return route.fulfill({
          json: [
            {
              id: 'synthetic-connection',
              email: 'host@example.test',
              status: 'active',
              lastSyncAt: null,
              lastError: null,
            },
          ],
        })
      if (path === '/api/members')
        return route.fulfill({
          json: [
            { user_id: me.userId, role: 'owner' },
            { user_id: 'synthetic-reviewer', role: 'reviewer' },
          ],
        })
      return route.fallback()
    })
    page.on('dialog', dialog => dialog.accept())
    await page.goto('/')
    await nav(
      page,
      action === 'disconnect' ? 'Gmail接続' : action === 'create property' ? '物件とFAQ' : '組織とメンバー',
    )
    if (action === 'add member') {
      await page.getByText('利用者IDで追加（ログイン済みの方）', { exact: true }).click()
      await page.getByLabel('Googleでログイン済みの利用者ID').fill('synthetic-new-reviewer')
    }
    if (action === 'create property') await page.getByLabel('物件名', { exact: true }).fill('追加した合成物件')
    const requested = page.waitForRequest(
      request => new URL(request.url()).pathname === mutation && request.method() !== 'GET',
    )
    await page
      .getByRole('button', {
        name:
          action === 'disconnect'
            ? '接続を解除'
            : action === 'remove member'
              ? '権限を解除'
              : action === 'add member'
                ? 'この組織に追加'
                : '物件を登録',
        exact: true,
      })
      .click()
    await requested
    await nav(page, '対応する仕事')
    await expect(page.locator('.inquiry-row')).toHaveCount(2)
    const delivered = page.waitForResponse(
      response => new URL(response.url()).pathname === mutation && response.request().method() !== 'GET',
    )
    release()
    await delivered
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('heading', { name: '対応する仕事', exact: true })).toBeVisible()
    await expect(page.locator('.inquiry-row')).toHaveCount(2)
  })
}

test('rich menu links open each destination without writes, including links from the earlier menu', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  // The four areas of the current menu.
  await page.goto('/?view=inbox&openExternalBrowser=1')
  await expect(page.getByRole('heading', { name: '対応する仕事', exact: true })).toBeVisible()
  await expect(page.locator('.inquiry-row')).toHaveCount(2)
  await page.goto('/?view=properties&openExternalBrowser=1')
  await expect(page.getByRole('heading', { name: '物件とFAQ', exact: true })).toBeVisible()
  await page.goto('/?view=status&openExternalBrowser=1')
  await expect(page.getByRole('heading', { name: '受付状況', exact: true })).toBeVisible()
  await expect(page.getByText('受付期間が終了しました', { exact: true })).toBeVisible()
  await page.goto('/?view=help&openExternalBrowser=1')
  await expect(page.getByRole('heading', { name: '使い方', exact: true })).toBeVisible()
  await expect(
    page.getByText('このアプリからゲストへメールを送ることはありません。返信を送るのは、いつもあなたです。'),
  ).toBeVisible()
  // Links of the earlier six-area menu keep working until the new menu replaces it.
  await page.goto('/?view=inbox&filter=drafts&openExternalBrowser=1')
  await expect(page.locator('.inquiry-row')).toHaveCount(1)
  await expect(page.locator('.inquiry-row')).toContainText('Wi-Fiについて')
  await page.goto('/?view=inbox&filter=review')
  await expect(page.locator('.inquiry-row')).toHaveCount(1)
  await expect(page.locator('.inquiry-row')).toContainText('鍵をなくしました')
  await page.goto('/?view=notifications')
  await expect(page.getByRole('heading', { name: '受付状況', exact: true })).toBeVisible()
  await page.goto('/?view=connections')
  await expect(page.getByRole('heading', { name: 'Gmail接続', exact: true })).toBeVisible()
  expect(writes).toEqual([])
})

test('login return restores only the allowed menu destination and clears it once', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/me', route => route.fulfill({ status: 401, json: { error: 'authentication_required' } }))
  await page.goto('/?view=help&redirect=https://example.test&tenantId=other')
  await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toBeVisible()
  await page.unroute('**/api/me')
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '使い方', exact: true })).toBeVisible()
  expect(new URL(page.url()).searchParams.get('tenantId')).toBeNull()
  expect(new URL(page.url()).searchParams.get('redirect')).toBeNull()
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '対応する仕事', exact: true })).toBeVisible()
})

test('an expired session sends the person to sign in and back to the same inquiry', async ({ page }) => {
  await apiFixture(page)
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await page.route('**/api/inbox/wifi/draft', route =>
    route.fulfill({ status: 401, json: { error: 'authentication_required' } }),
  )
  const login = page.waitForRequest(r => new URL(r.url()).pathname === '/auth/login')
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click()
  await login
  await page.waitForURL(/\/auth\/login/)
  // The sign-in page itself offers another Google account.
  await expect(page.getByRole('link', { name: '別のGoogleアカウントでログイン' })).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('stay-inbox-return') ?? 'null')?.search)).toBe(
    '?inbox=wifi',
  )
})

test('viewer status screen explains permissions without calling owner APIs', async ({ page }) => {
  const writes = await apiFixture(page, { role: 'viewer' }),
    forbidden: string[] = []
  await page.route('**/api/live-review', route => {
    forbidden.push('live')
    return route.abort()
  })
  await page.route('**/api/operations', route => {
    forbidden.push('ops')
    return route.abort()
  })
  await page.route('**/api/inbox-metrics', route => {
    forbidden.push('metrics')
    return route.abort()
  })
  await page.goto('/?view=notifications')
  await expect(page.getByText('受付期間・通知先・利用上限の変更は組織の管理者（オーナー）が行います。')).toBeVisible()
  await expect(page.getByText('受付期間が終了しました', { exact: true })).toBeVisible()
  expect(forbidden).toEqual([])
  expect(writes).toEqual([])
})

test('draft filter explains page limits and can find a draft on the next page', async ({ page }) => {
  const writes = await apiFixture(page)
  const previous = {
    ...inbox[0],
    id: '88888888-8888-4888-8888-888888888888',
    createdAt: 1,
    content: { ...inbox[0].content!, subject: '以前の返信案' },
  }
  await page.route('**/api/inbox**', route => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/api/inbox') return route.fallback()
    const rows = url.searchParams.has('before')
      ? [previous]
      : Array.from({ length: 50 }, (_, i) => ({
          ...inbox[1],
          id: `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`,
          createdAt: 2000 - i,
        }))
    return route.fulfill({
      json: {
        items: url.searchParams.has('before') ? rows : [],
        next: url.searchParams.has('before') ? null : { time: 1951, id: '99999999-9999-4999-8999-000000000049' },
        scope: 'page',
      },
    })
  })
  await page.goto('/?filter=drafts')
  await expect(page.getByText(/このページ：受信記録0件/)).toBeVisible()
  await page.getByRole('button', { name: '以前の仕事を表示' }).click()
  await expect(page.locator('.inquiry-row').filter({ hasText: '以前の返信案' })).toBeVisible()
  expect(writes).toEqual([])
})

test('menu destinations fit a narrow mobile viewport', async ({ page }) => {
  await apiFixture(page)
  await page.setViewportSize({ width: 360, height: 780 })
  for (const [view, heading] of [
    ['inbox', '対応する仕事'],
    ['properties', '物件とFAQ'],
    ['status', '受付状況'],
    ['help', '使い方'],
  ]) {
    await page.goto('/?view=' + view)
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  }
  // On a phone the navigation opens from the menu button and closes after a choice.
  await page.getByRole('button', { name: 'メニュー', exact: true }).click()
  await expect(page.locator('nav')).toBeVisible()
  await page.locator('nav').getByRole('button', { name: '受付状況', exact: true }).click()
  await expect(page.getByRole('heading', { name: '受付状況', exact: true })).toBeVisible()
  await expect(page.locator('nav')).toBeHidden()
})

test('confirming the property shows the judged draft for the stored message without sending', async ({ page }) => {
  const writes = await apiFixture(page)
  let judged = false
  const pending: InboxDto = {
    id: '88888888-8888-4888-8888-888888888888',
    propertyId: null,
    suggestedListingId: null,
    status: 'review',
    reason: 'property_confirmation_required',
    urgent: false,
    createdAt: 3000,
    content: { subject: 'Wi-Fiのパスワード', body: 'Wi-Fiのパスワードを教えてください。', draft: '' },
  }
  await serveInbox(page, () => [
    judged
      ? {
          ...pending,
          propertyId: property.id,
          status: 'draft_only',
          reason: 'draft_only',
          content: { ...pending.content!, draft: 'Wi-Fi: Synthetic Guest' },
        }
      : pending,
  ])
  await page.route('**/api/inbox/' + pending.id + '/property', route => {
    const request = route.request()
    writes.push({
      path: new URL(request.url()).pathname,
      method: request.method(),
      body: request.postDataJSON(),
      csrf: request.headers()['x-csrf-token'],
    })
    judged = true
    return route.fulfill({ json: { updated: true } })
  })
  await page.goto('/')
  await expect(page.locator('.inquiry-row')).toContainText('物件の確認が必要')
  await openInquiry(page, pending.id)
  await expect(page.getByRole('heading', { name: 'どの物件の問い合わせですか？' })).toBeVisible()
  await expect(reply(page)).toHaveValue('')
  await page.getByRole('button', { name: '物件を確認して返信案を判定' }).click()
  await expect(reply(page)).toHaveValue('Wi-Fi: Synthetic Guest')
  await expect(page.getByText('返信案あり', { exact: true })).toBeVisible()
  expect(writes).toEqual([
    {
      path: '/api/inbox/' + pending.id + '/property',
      method: 'POST',
      csrf: me.csrf,
      body: { propertyId: property.id },
    },
  ])
  await expect(page.getByRole('button', { name: '確認して元スレッドへ送信' })).toHaveCount(0)
})

test('registers the Airbnb listing on confirmation by default and edits it in the property settings', async ({
  page,
}) => {
  const writes = await apiFixture(page)
  const pending: InboxDto = {
    id: '99999999-9999-4999-8999-999999999999',
    propertyId: null,
    suggestedListingId: '4242',
    status: 'review',
    reason: 'property_confirmation_required',
    urgent: false,
    createdAt: 3000,
    content: { subject: '駐車場の確認テスト', body: '駐車場はありますか？', draft: '', listingId: '4242' },
  }
  const record = (request: import('@playwright/test').Request) =>
    writes.push({
      path: new URL(request.url()).pathname,
      method: request.method(),
      body: request.postDataJSON(),
      csrf: request.headers()['x-csrf-token'],
    })
  await serveInbox(page, [pending])
  await page.route('**/api/inbox/' + pending.id + '/property', route => {
    record(route.request())
    return route.fulfill({ json: { updated: true } })
  })
  await page.route('**/api/properties/*/listing', route => {
    record(route.request())
    return route.fulfill({ json: { externalListingId: '5151' } })
  })
  await page.goto('/')
  await openInquiry(page, pending.id)
  await expect(page.getByRole('checkbox', { name: /4242/ })).toBeChecked()
  await page.getByRole('button', { name: '物件を確認して返信案を判定' }).click()
  await expect
    .poll(() => writes)
    .toEqual([
      {
        path: '/api/inbox/' + pending.id + '/property',
        method: 'POST',
        csrf: me.csrf,
        body: { propertyId: property.id, rememberListing: true },
      },
    ])
  await page.goto('/?view=properties')
  const listing = page.getByRole('textbox', { name: 'Airbnbの物件URL または ID' })
  await expect(listing).toHaveValue('')
  await listing.fill('5151')
  await page.getByRole('button', { name: '物件IDを保存' }).click()
  await expect
    .poll(() => writes.at(-1))
    .toEqual({
      path: '/api/properties/' + property.id + '/listing',
      method: 'PUT',
      csrf: me.csrf,
      body: { externalListingId: '5151' },
    })
})

test('marks an inquiry handled only after the person confirms, without sending mail', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/inbox/wifi/handled', route => {
    const request = route.request()
    writes.push({
      path: new URL(request.url()).pathname,
      method: request.method(),
      body: request.postDataJSON(),
      csrf: request.headers()['x-csrf-token'],
    })
    return route.fulfill({ json: { updated: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: '対応済みにする' }).click()
  await expect(page.getByRole('button', { name: '対応済みにする' })).toBeEnabled()
  expect(writes).toEqual([])
  page.once('dialog', dialog => {
    expect(dialog.message()).toContain('ゲストへのメールは送信しません')
    return dialog.accept()
  })
  await page.getByRole('button', { name: '対応済みにする' }).click()
  await expect
    .poll(() => writes)
    .toEqual([
      {
        path: '/api/inbox/wifi/handled',
        method: 'POST',
        body: { confirm: true, expectedSharedWorkRevision: 0 },
        csrf: me.csrf,
      },
    ])
  // Back on the list with a confirmation, ready for the next inquiry.
  await expect(page.getByRole('heading', { name: '対応する仕事', exact: true })).toBeVisible()
  await expect(page.locator('#notice')).toContainText('対応済みにしました。')
})

test('status shows response times and edit amounts, and survives a failed summary', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.goto('/?view=status')
  await expect(page.getByRole('heading', { name: '対応の記録（直近30日）' })).toBeVisible()
  await expect(page.getByText('通知から3時間以上未対応の仕事: 1件')).toBeVisible()
  await expect(page.getByText('通知から最初に開くまでの経過時間（中央値）: 45分（2件）')).toBeVisible()
  await expect(page.getByText('通知から対応記録までの経過時間（中央値）: 2時間15分（4件）')).toBeVisible()
  await expect(
    page.getByText(
      '保存した下書きの修正: 修正なし 1件 / 小さな修正（20%以下） 1件 / 大きな修正 1件 / 返信案なしで作成 1件 / 保存せず対応済み 1件',
    ),
  ).toBeVisible()
  await page.route('**/api/inbox-metrics', route =>
    route.fulfill({ status: 503, json: { error: 'metrics_unavailable' } }),
  )
  await page.getByRole('button', { name: '更新' }).click()
  await expect(page.getByText('対応の記録を取得できません。時間をおいて更新してください。')).toBeVisible()
  await expect(page.getByText('利用上限とLINE通知の詳細', { exact: true })).toBeVisible()
  expect(writes).toEqual([])
})

const replyEvidence: NonNullable<InboxDto['evidence']> = {
  propertyName: '合成テスト物件',
  current: true,
  edited: false,
  answeredTopics: ['Wi-Fiの接続情報', '駐車場の利用案内'],
  reviewQuestions: [],
  sources: [
    { faqId: 'wifi', label: 'Wi-Fiの接続方法', answer: 'Wi-Fi: Synthetic Guest' },
    { faqId: 'parking', label: '駐車場はありますか', answer: 'One parking space is available.' },
  ],
}
test('shows grounded sources and copies the edited draft without saving or marking handled', async ({
  page,
}, testInfo) => {
  const writes = await apiFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          sessionStorage.setItem('test-copied', text)
        },
      },
    }),
  )
  await serveInbox(page, [
    {
      ...inbox[0],
      evidence: replyEvidence,
      content: { ...inbox[0].content!, airbnbThreadUrl: 'https://www.airbnb.jp/hosting/thread/1234567890' },
    },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByText('根拠：合成テスト物件の確認済みFAQ ・ Wi-Fiの接続情報・駐車場の利用案内')).toBeVisible()
  await page.getByText('回答の根拠を見る（FAQ 2件）', { exact: true }).click()
  await expect(page.getByText('One parking space is available.', { exact: true })).toBeVisible()
  await reply(page).fill('Wi-Fi: Synthetic Guest\nOne parking space is available.\nThank you!')
  await page.getByRole('button', { name: '返信案をコピー', exact: true }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('test-copied'))).toBe(await reply(page).inputValue())
  await expect(page.locator('#notice')).toContainText('返信案をコピーしました。')
  // The Airbnb conversation opens outside the app, from Airbnb's own reply link.
  const airbnb = page.getByRole('link', { name: 'Airbnbで返信する（会話を開く）' })
  await expect(airbnb).toHaveAttribute('href', 'https://www.airbnb.jp/hosting/thread/1234567890')
  await expect(airbnb).toHaveAttribute('target', '_blank')
  await expect(airbnb).toHaveAttribute('rel', 'noopener noreferrer')
  expect(writes).toEqual([])
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('grounded-reply-mobile.png'), fullPage: true })
})
test('lets the host choose English without overwriting edits or bypassing unresolved questions', async ({ page }) => {
  const writes = await apiFixture(page)
  const english = 'We can store bags from noon. Please keep valuables with you.'
  const japanese = '正午から荷物をお預かりできます。'
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => sessionStorage.setItem('test-copied', text) },
    }),
  )
  await serveInbox(page, [
    {
      ...inbox[0],
      status: 'review',
      reason: 'supported_review',
      content: { ...inbox[0].content!, draft: japanese },
      evidence: { ...replyEvidence, englishForReview: english, reviewQuestions: ['May we check in early?'] },
    },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  const edit = reply(page)
  const selectEnglish = page.getByRole('button', { name: '英語の案を返信欄に入れる' })
  const copy = page.getByRole('button', { name: '返信案をコピー', exact: true })
  await expect(edit).toHaveValue(japanese)
  await edit.fill(japanese + '入力途中')
  await expect(selectEnglish).toBeDisabled()
  await edit.fill(japanese)
  await selectEnglish.click()
  await expect(edit).toHaveValue(english)
  await expect(copy).toBeDisabled()
  await page.getByRole('checkbox', { name: '質問と回答の根拠を照合し、回答漏れを確認しました' }).check()
  await copy.click()
  expect(await page.evaluate(() => sessionStorage.getItem('test-copied'))).toBe(english)
  expect(writes).toEqual([])
})

test('requires explicit coverage review and prevents copying when source versions are stale', async ({ page }) => {
  await apiFixture(page)
  let current = true
  await serveInbox(page, () => [
    {
      ...inbox[0],
      status: 'review',
      reason: 'supported_review',
      evidence: { ...replyEvidence, current, reviewQuestions: ['Is parking available?'] },
    },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  const copy = page.getByRole('button', { name: '返信案をコピー', exact: true }),
    review = page.getByRole('checkbox', { name: '質問と回答の根拠を照合し、回答漏れを確認しました' })
  await expect(copy).toBeDisabled()
  await expect(page.getByText('Is parking available?', { exact: true }).first()).toBeVisible()
  await review.check()
  await expect(copy).toBeEnabled()
  await review.uncheck()
  await expect(copy).toBeDisabled()
  current = false
  await page.getByRole('button', { name: '← 仕事の一覧へ' }).click()
  await openInquiry(page, 'wifi')
  await expect(page.getByText('物件情報またはFAQが更新されています。', { exact: false })).toBeVisible()
  await review.check()
  await expect(copy).toBeDisabled()
})

test('shows concrete proposal drafts as unconfirmed options on a narrow screen', async ({ page }, testInfo) => {
  const writes = await apiFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const draft = '当日の準備状況と置き場所を確認します。難しい場合は近隣の荷物預かり施設も候補として確認します。'
  await serveInbox(page, [
    {
      ...inbox[0],
      status: 'review',
      reason: 'faq_unmatched',
      content: { ...inbox[0].content!, draft, draftSource: 'provisional', provisionalKind: 'proposal' },
      focus: { topic: '荷物預かりについて（提案付き仮案）', checks: ['清掃状況と置き場所を確認'] },
    },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('heading', { name: '対応候補のある仮返信案', exact: true })).toBeVisible()
  await expect(
    page.getByText(
      '対応候補を含む仮案です。質問への回答は未完了です。未確認の事実・対応可否を確認してから使ってください。',
      { exact: true },
    ),
  ).toBeVisible()
  await expect(reply(page)).toHaveValue(draft)
  await expect(page.getByRole('button', { name: /承認して送信/ })).toHaveCount(0)
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('proposal-mobile.png'), fullPage: true })
  expect(writes).toEqual([])
})

test('shows an unmatched FAQ question as a concrete decision with no invented reply', async ({ page }, testInfo) => {
  const writes = await apiFixture(page),
    question = '备用垃圾袋在哪里？ <img src=x onerror=alert(1)>'
  await serveInbox(page, [
    {
      ...inbox[0],
      status: 'review',
      reason: 'semantic_faq_missing',
      content: { ...inbox[0].content!, draft: '', draftSource: 'none' },
      evidence: null,
      resolution: { kind: 'missing', replyLanguage: 'zh-Hans', guestLanguage: 'other', questions: [question] },
    },
  ])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('heading', { name: '判断・回答が必要な質問' })).toBeVisible()
  await expect(page.getByText(question, { exact: true })).toBeVisible()
  await expect(reply(page)).toHaveValue('')
  await expect(page.getByText('返信案はありません。', { exact: false })).toBeVisible()
  await expect(page.locator('.main img')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /承認して送信/ })).toHaveCount(0)
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('faq-missing-mobile.png'), fullPage: true })
  expect(writes).toEqual([])
})
test('shows a same-language FAQ reply with only the unresolved question for review', async ({ page }) => {
  const writes = await apiFixture(page),
    draft = 'Wi-Fi 네트워크: Synthetic Guest',
    question = '공항 픽업을 예약해 주실 수 있나요?'
  await serveInbox(page, [
    {
      ...inbox[0],
      status: 'review',
      reason: 'supported_review',
      content: { ...inbox[0].content!, draft, draftSource: 'template' },
      evidence: { ...replyEvidence, reviewQuestions: [question] },
      resolution: { kind: 'partial', replyLanguage: 'ko', guestLanguage: 'other', questions: [question] },
    },
  ])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByText('質問の言語に合わせた確認済みFAQの返信案です（韓国語）。', { exact: true })).toBeVisible()
  await expect(reply(page)).toHaveValue(draft)
  await expect(page.getByText(question, { exact: true })).toHaveCount(1)
  await expect(page.getByRole('button', { name: '返信案をコピー', exact: true })).toBeDisabled()
  await page.getByRole('checkbox', { name: '質問と回答の根拠を照合し、回答漏れを確認しました' }).check()
  await expect(page.getByRole('button', { name: '返信案をコピー', exact: true })).toBeEnabled()
  expect(writes).toEqual([])
})

test('shows the Japanese brief, prior records and a stopped LINE preview without any write', async ({
  page,
}, testInfo) => {
  const writes = await apiFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const hostile = '<img src=x onerror=alert(1)>'
  await serveInbox(page, [
    {
      ...inbox[0],
      brief: {
        questions: ['通常より早く入室できるか知りたい'],
        decisions: ['早期入室の可否を判断'],
        answerable: ['通常のチェックイン時刻・手順'],
        unanswered: ['通常より早く入室できるか知りたい'],
        remainingQuestionCount: 1,
        remainingDecisionCount: 0,
        partCount: 2,
        sourceCount: 1,
        delivery: 'unsent',
        deliveryLabel: 'ゲストへのメールは未送信',
      },
    },
  ])
  await page.route('**/api/inbox/wifi/conversation', route =>
    route.fulfill({
      json: {
        entries: [
          {
            id: 'old',
            receivedAt: 1000,
            status: 'closed',
            text: '以前の質問 ' + hostile,
            textSource: 'guest',
            translation: '',
            savedDraft: '以前保存した案',
            propertyVersionsMatch: false,
          },
        ],
        truncated: true,
        unreadable: 0,
      },
    }),
  )
  await page.route('**/api/inbox/wifi/line-preview', route =>
    route.fulfill({
      json: {
        heading: ['要確認の返信案です', 'ゲストへのメールは送信していません'],
        body: ['ゲストの質問（日本語の要点）', '早期入室の可否を判断'],
        lineEnabled: false,
        sendPerformed: false,
      },
    }),
  )
  await page.goto('/')
  // The list names the guest's question in Japanese.
  await expect(page.locator('.inquiry-row')).toContainText('通常より早く入室できるか知りたい')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('heading', { name: 'ゲストの質問' })).toBeVisible()
  await expect(page.getByText('日本語の要点（保存済みの判定から整理。全文の翻訳ではありません）')).toBeVisible()
  await expect(page.getByText('ほか1件の質問があります。原文を確認してください。')).toBeVisible()
  await expect(page.getByText('早期入室の可否を判断', { exact: true })).toBeVisible()
  await moreActions(page)
  await page.getByRole('button', { name: '同じ会話の過去記録を見る' }).click()
  await page.getByText('ゲスト本文', { exact: false }).click()
  await expect(page.getByText('以前の質問 ' + hostile, { exact: true })).toBeVisible()
  await expect(page.getByText('当時保存された下書き・送信確認は未実施', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'LINE通知を送らずにプレビュー' }).click()
  await expect(page.getByRole('heading', { name: 'LINE通知のプレビュー・LINE未送信' })).toBeVisible()
  await expect(page.getByText('現在、LINE通知は停止しています。ここから送信はしません。')).toBeVisible()
  await expect(page.locator('.main img')).toHaveCount(0)
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('goal-completion-mobile.png'), fullPage: true })
  expect(writes).toEqual([])
})
test('records optional self-reported review work seconds without changing the inquiry', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/inbox/wifi/evaluation', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: evaluation })
    writes.push({
      path: '/api/inbox/wifi/evaluation',
      method: 'PUT',
      body: route.request().postDataJSON(),
      csrf: route.request().headers()['x-csrf-token'],
    })
    return route.fulfill({ json: { saved: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await moreActions(page)
  await page.getByRole('button', { name: 'この問い合わせを評価', exact: true }).click()
  await page.getByLabel('確認・修正に実際にかかった時間（秒・任意）', { exact: true }).fill('90')
  await page.getByRole('button', { name: '評価・利用記録を保存', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].body).toMatchObject({ reviewSeconds: 90, label: 'unknown' })
})

test('blocks copying a retained draft until translated-first source parsing has been reviewed', async ({ page }) => {
  const writes = await apiFixture(page)
  await serveInbox(page, [{ ...inbox[0], sourceReviewRequired: true }])
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByText('原文と日本語訳の読み分けを更新しました。', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '返信案をコピー', exact: true })).toBeDisabled()
  expect(writes).toEqual([])
})

test('prepared owner opens a short setup flow and approves the exact displayed property version', async ({
  page,
}, testInfo) => {
  const writes = await apiFixture(page)
  await page.route('**/api/me', route => route.fulfill({ json: { ...me, betaEnabled: true, setupRequired: true } }))
  let confirmed = false
  await page.route('**/api/setup', route =>
    route.fulfill({
      json: {
        assisted: true,
        servicePaused: true,
        properties: [{ id: property.id, name: property.name, revision: 1, ready: true, confirmed }],
        defaults: { days: 30, maxMessages: 100, maxJevCalls: 400, maxNotifications: 320 },
      },
    }),
  )
  await page.route('**/api/setup/confirm', route => {
    writes.push({
      path: '/api/setup/confirm',
      method: 'POST',
      body: route.request().postDataJSON(),
      csrf: route.request().headers()['x-csrf-token'],
    })
    confirmed = true
    return route.fulfill({ json: { confirmed: true } })
  })
  await page.route('**/api/connections', route =>
    route.fulfill({
      json: [
        {
          id: betaState.connectionId,
          email: 'synthetic@example.test',
          status: 'active',
          watchExpiresAt: null,
          lastSyncAt: null,
          lastError: null,
        },
      ],
    }),
  )
  await page.route('**/api/beta/mailboxes', route => route.fulfill({ json: [betaState] }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '利用をはじめる', exact: true })).toBeVisible()
  await expect(
    page.getByText('現在は運営側でLINE通知を停止しています。設定を済ませても、通知は再開されません。'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'この内容で確認済みにする' }).click()
  expect(writes).toEqual([])
  await page.getByRole('checkbox', { name: 'この物件の事実・FAQ・適用条件を確認しました' }).check()
  await page.getByRole('button', { name: 'この内容で確認済みにする' }).click()
  await expect(page.getByText('現在の内容を確認済みです。')).toBeVisible()
  expect(writes[0]).toEqual({
    path: '/api/setup/confirm',
    method: 'POST',
    body: { propertyId: property.id, expectedConfigRevision: 1, confirmed: true },
    csrf: me.csrf,
  })
  await expect(page.getByLabel('期間全体のAI判定試行上限')).toBeHidden()
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('assisted-setup-mobile.png'), fullPage: true })
})
test('operator prepares a customer without sending invitations and ordinary owners cannot see its entry', async ({
  page,
}) => {
  await apiFixture(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: '顧客の利用準備', exact: true })).toBeHidden()
  await page.route('**/api/me', route => route.fulfill({ json: { ...me, operator: true } }))
  await page.route('**/api/admin/customers', route =>
    route.fulfill({
      json: [
        {
          id: property.tenant_id,
          name: '合成のお客様',
          ownerEmail: 'synthetic@example.test',
          expiresAt: Date.now() + 86400000,
          claimed: false,
        },
      ],
    }),
  )
  await page.goto('/?view=admin')
  await expect(page.getByRole('heading', { name: '新しいオーナーを準備' })).toBeVisible()
  await expect(page.getByText('synthetic@example.test', { exact: true })).toBeVisible()
  await expect(
    page.getByText(
      'このメールのGoogle本人認証を通った方だけが参加できます。招待の有効期間は14日間です。ここからメールやLINEは送りません。',
    ),
  ).toBeVisible()
})
test('Sheet diff requires explicit approval and binds publication to the preview', async ({ page }, testInfo) => {
  await apiFixture(page)
  const writes: Record<string, unknown>[] = []
  await page.route('**/api/sheets/connection', route => route.fulfill({ json: { connected: true } }))
  await page.route('**/api/properties/' + property.id + '/sheets/preview', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({
      json: {
        previewId: 'synthetic-preview',
        expectedConfigRevision: 1,
        expiresAt: Date.now() + 86400000,
        facts: { wifi_ssid: 'Updated Guest' },
        faqs: [],
        changes: { facts: ['wifi_ssid'], faqs: [] },
        sourceUrl: 'https://docs.google.com/spreadsheets/d/' + 'A'.repeat(44) + '/edit',
        published: false,
      },
    })
  })
  await page.route('**/api/properties/' + property.id + '/sheets/publish', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { published: true } })
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/?view=properties')
  await page
    .getByLabel('GoogleスプレッドシートURL')
    .fill('https://docs.google.com/spreadsheets/d/' + 'A'.repeat(44) + '/edit')
  await page.getByRole('button', { name: '内容を読み込み、差分を確認' }).click()
  await expect(page.getByText('Updated Guest', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '差分を確認して物件情報とFAQを反映' }).click()
  expect(writes).toHaveLength(1)
  await page.getByRole('checkbox', { name: 'この物件への反映内容を確認しました' }).check()
  await page.getByRole('button', { name: '差分を確認して物件情報とFAQを反映' }).click()
  await expect.poll(() => writes.length).toBe(2)
  expect(writes[1]).toEqual({ previewId: 'synthetic-preview', confirmed: true })
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('sheets-import-mobile.png'), fullPage: true })
})

test('restores the selected property and pending Sheet URL after Google authorization without fetching its data', async ({
  page,
}) => {
  await apiFixture(page)
  const second = { ...property, id: '99999999-9999-4999-8999-999999999999', name: '2つ目の合成物件' }
  await page.route('**/api/properties', route => route.fulfill({ json: [property, second] }))
  const pending = 'https://docs.google.com/spreadsheets/d/' + 'Z'.repeat(44) + '/edit'
  await page.goto('/?view=properties')
  await page.evaluate(
    ({ tenant, id, url }) => {
      sessionStorage.setItem('stay-inbox-property:' + tenant, id)
      sessionStorage.setItem('stay-inbox-sheet:' + tenant + ':' + id, JSON.stringify({ url, at: Date.now() }))
    },
    { tenant: me.tenantId, id: second.id, url: pending },
  )
  await page.reload()
  await expect(page.getByLabel('物件を選択', { exact: true })).toHaveValue(second.id)
  await expect(page.getByLabel('GoogleスプレッドシートURL')).toHaveValue(pending)
})

test('shows a newer host reply as a confirmation candidate without automatically marking handled', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/inbox/wifi', route =>
    route.fulfill({
      json: { ...inbox.find(i => i.id === 'wifi')!, hostReplyCandidate: { receivedAt: Date.now() } },
    }),
  )
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByText('ホストの返信通知を確認しました。', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toBeVisible()
  expect(writes).toEqual([])
})

test('shows question-level host coverage and distinct pending reasons without any write on view', async ({
  page,
}, testInfo) => {
  const writes = await apiFixture(page)
  const item: InboxDto = {
    ...inbox[0],
    hostReplyCandidate: {
      receivedAt: Date.now(),
      assessed: true,
      canRetry: false,
      hostReplies: [
        { sentAt: Date.now() - 10000, text: 'The password is on the welcome card.' },
        { sentAt: Date.now(), text: 'I will check the taxi request. <img src=x onerror=alert(1)>' },
      ],
      matches: [
        { question: 'Where is the Wi-Fi password?', status: 'answered' },
        { question: 'Could you arrange a taxi?', status: 'unanswered' },
        { question: 'What about the other thing?', status: 'uncertain' },
      ],
    },
    brief: {
      questions: ['Wi-Fiの接続情報・利用方法を知りたい'],
      decisions: [],
      answerable: [],
      unanswered: [],
      remainingQuestionCount: 0,
      remainingDecisionCount: 0,
      partCount: 3,
      sourceCount: 0,
      delivery: 'unsent',
      deliveryLabel: 'ゲストへのメールは未送信',
      unansweredDetails: [
        { question: '物品の入手先', kind: 'faq_missing', reason: '確認済みFAQに回答がない' },
        { question: 'タクシーの手配', kind: 'host_action', reason: 'ホストの個別判断・対応が必要' },
        { question: 'その他の依頼', kind: 'uncertain', reason: '判定が不確実・再確認が必要' },
      ],
    },
  }
  await page.route('**/api/inbox/wifi', route => route.fulfill({ json: item }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  const coverage = page.locator('section').filter({ has: page.getByRole('heading', { name: 'ホスト返信との照合' }) })
  for (const label of ['回答あり', '未回答', '判断できない'])
    await expect(coverage.getByText(label, { exact: true })).toBeVisible()
  for (const detail of item.brief!.unansweredDetails!)
    await expect(page.getByText(detail.question + '：' + detail.reason, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'ホスト返信を質問ごとに照合' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toBeVisible()
  expect(writes).toEqual([])
  await page.getByText('ホスト返信の原文を確認（2通）', { exact: true }).click()
  await expect(page.getByText('The password is on the welcome card.', { exact: true })).toBeVisible()
  await expect(
    page.getByText('I will check the taxi request. <img src=x onerror=alert(1)>', { exact: true }),
  ).toBeVisible()
  expect(await page.locator('.preview img').count()).toBe(0)
  expect(writes).toEqual([])
  await noPageOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('question-coverage-mobile.png'), fullPage: true })
})

test('shows a stored non-request verdict without unanswered labels or fabricated decisions', async ({ page }) => {
  const writes = await apiFixture(page)
  await page.route('**/api/inbox/wifi', route =>
    route.fulfill({
      json: {
        ...inbox[0],
        reason: 'no_request_detected',
        content: { subject: '合成リアクション', body: 'Thanks!', draft: '' },
        brief: {
          questions: ['新しい質問・依頼はありません'],
          decisions: [],
          answerable: [],
          unanswered: [],
          unansweredDetails: [],
          remainingQuestionCount: 0,
          remainingDecisionCount: 0,
          partCount: 1,
          sourceCount: 0,
          delivery: 'unsent',
          deliveryLabel: 'ゲストへのメールは未送信',
        },
      },
    }),
  )
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByText('新しい質問・依頼はありません', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '質問ごとの未回答理由' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '返信案', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '返信不要の連絡', exact: true })).toBeVisible()
  expect(writes).toEqual([])
})

test('only explicitly rechecks host coverage with CSRF and refreshes the result', async ({ page }) => {
  const writes = await apiFixture(page)
  let assessed = false
  const checks: { body: unknown; csrf?: string }[] = []
  await page.route('**/api/inbox/wifi', route =>
    route.fulfill({
      json: {
        ...inbox[0],
        hostReplyCandidate: {
          receivedAt: Date.now(),
          assessed,
          canRetry: !assessed,
          matches: assessed ? [{ question: 'Where is the password?', status: 'answered' }] : [],
        },
      },
    }),
  )
  await page.route('**/api/inbox/wifi/host-coverage', route => {
    checks.push({ body: route.request().postDataJSON(), csrf: route.request().headers()['x-csrf-token'] })
    assessed = true
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('button', { name: 'ホスト返信を質問ごとに照合' })).toBeVisible()
  expect(checks).toEqual([])
  await page.getByRole('button', { name: 'ホスト返信を質問ごとに照合' }).click()
  await expect(page.getByText('回答あり', { exact: true })).toBeVisible()
  expect(checks).toEqual([{ body: {}, csrf: 'synthetic-csrf' }])
  expect(writes).toEqual([])
})

test('does not offer a host coverage retry after the limit or to a viewer', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/inbox/wifi', route =>
    route.fulfill({
      json: {
        ...inbox[0],
        hostReplyCandidate: { receivedAt: Date.now(), assessed: false, canRetry: false, matches: [] },
      },
    }),
  )
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await expect(page.getByText('現在は照合できません。原文とホスト返信を直接確認してください。')).toBeVisible()
  await expect(page.getByRole('button', { name: 'ホスト返信を質問ごとに照合' })).toHaveCount(0)
  await page.route('**/api/me', route => route.fulfill({ json: { ...me, role: 'viewer' } }))
  await page.route('**/api/inbox/wifi', route =>
    route.fulfill({
      json: {
        ...inbox[0],
        hostReplyCandidate: { receivedAt: Date.now(), assessed: false, canRetry: true, matches: [] },
      },
    }),
  )
  await page.reload()
  await openInquiry(page, 'wifi')
  await expect(page.getByRole('heading', { name: 'ホスト返信との照合' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'ホスト返信を質問ごとに照合' })).toHaveCount(0)
})

for (const width of [375, 390, 1280])
  test(`work and records stay distinct and conversation records remain individually reachable at ${width}px`, async ({
    page,
  }, testInfo) => {
    const writes = await apiFixture(page)
    const items: InboxDto[] = [
      {
        ...inbox[1],
        urgent: false,
        work: { kind: 'check', label: '確認が必要', nextAction: '原文を確認してください。' },
        conversation: { key: 'same-conversation', mailboxKey: 'a' },
      },
      ...Array.from({ length: 3 }, (_, n) => ({
        ...inbox[0],
        id: 'record-' + n,
        status: 'review' as const,
        reason: 'no_request_detected',
        work: { kind: 'record' as const, label: '返信不要の連絡', nextAction: '履歴として保存しています。' },
        conversation: { key: 'same-conversation', mailboxKey: n % 2 ? 'a' : 'b' },
        content: { ...inbox[0].content!, subject: '到着報告・了承', draft: '' },
      })),
    ]
    await serveInbox(page, items)
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/')
    await expect(page.locator('.inquiry-row')).toHaveCount(1)
    await expect(page.locator('.inquiry-row')).toContainText('確認が必要')
    const records = page.getByRole('button', { name: '連絡・記録', exact: true })
    await expect(records).toBeVisible()
    await records.click()
    await expect(page.locator('.inquiry-row')).toHaveCount(1)
    await expect(page.locator('.inquiry-row')).toContainText('返信不要の連絡')
    await expect(page.getByText('返信不要の連絡と、対応を終えた記録を確認できます。', { exact: true })).toBeVisible()
    await expect(page.getByText('返信や確認が必要な会話を表示します。', { exact: true })).toHaveCount(0)
    await page.getByText('この表示範囲の受信記録3件', { exact: true }).click()
    await expect(page.locator('.record-link')).toHaveCount(3)
    await noPageOverflow(page)
    for (const button of await page.locator('.filters button').all())
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await page.screenshot({ path: testInfo.outputPath('records.png'), fullPage: true })
    expect(writes).toEqual([])
  })

test('keeps the unsaved reply on cancelled navigation and a failed save, with clipboard recovery', async ({ page }) => {
  await apiFixture(page)
  await page.goto('/')
  await openInquiry(page, 'wifi')
  await reply(page).fill('保存前の返信文')
  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: '← 仕事の一覧へ' }).click()
  await expect(reply(page)).toHaveValue('保存前の返信文')
  await expect(page).toHaveURL(/inbox=wifi/)
  await page.route('**/api/inbox/wifi/draft', route =>
    route.fulfill({ status: 409, json: { error: 'version_conflict' } }),
  )
  await page.getByRole('button', { name: '下書きを保存', exact: true }).click()
  await expect(reply(page)).toHaveValue('保存前の返信文')
  await expect(page.getByText('編集中・未保存', { exact: true })).toBeVisible()
  await page.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw Error('blocked')
        },
      },
    }),
  )
  await page.getByRole('button', { name: '返信案をコピー', exact: true }).click()
  await expect(page.locator('.panel.warn[role=alert]')).toContainText('コピーできませんでした')
  await expect(reply(page)).toHaveValue('保存前の返信文')
})

for (const scenario of [
  {
    name: 'conditional',
    reason: 'conditional_pending_approval',
    question: 'Can we enter before check-in?',
    answer: 'You can enter the room before check-in if cleaning is finished.',
    heading: '条件付きの回答（承認待ち）',
    explanation: '条件によって答えが変わるため、自動では公開していません。条件を確認して承認してください。',
    action: 'FAQの下書きを作る（条件を確認）',
  },
  {
    name: 'low-confidence standing',
    reason: 'verification_pending_approval',
    question: 'Is there a smoking area inside the building?',
    answer: 'There is no smoking area inside the building.',
    heading: 'FAQ候補（最終確認待ち）',
    explanation: '回答や適用条件の最終確認が必要です。原文と現在のFAQを照合してください。',
    action: 'FAQの下書きを作る（原文を確認）',
  },
]) {
  test(`shows a ${scenario.name} host answer as waiting for approval and drafts it only on the owner action`, async ({
    page,
  }) => {
    const writes = await apiFixture(page)
    await page.setViewportSize({ width: 375, height: 844 })
    const { question, answer } = scenario
    const source = {
      inboxId: '88888888-8888-4888-8888-888888888888',
      noticeId: '99999999-9999-4999-8999-999999999999',
      sourceKey: 'A'.repeat(43),
      noticeKey: 'B'.repeat(43),
    }
    await page.route('**/api/inbox/wifi/faq-learning', route =>
      route.fulfill({
        json: {
          propertyId: property.id,
          propertyName: property.name,
          state: 'deferred',
          reason: scenario.reason,
          question,
          hostReplies: [{ text: answer, sentAt: 1000 }],
          faqIds: [],
          currentFaqIds: [],
          source,
          candidate: null,
          pending: [
            {
              language: 'en',
              question,
              answer,
              ...(scenario.name === 'conditional' ? {} : { reason: 'verification' }),
            },
          ],
        },
      }),
    )
    await page.goto('/')
    await openInquiry(page, 'wifi')
    await page.getByText('ホスト回答を次にも使う', { exact: true }).click()
    await expect(page.getByRole('heading', { name: scenario.heading, exact: true })).toBeVisible()
    await expect(page.getByText(scenario.explanation, { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'FAQの下書きを作る', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: scenario.action, exact: true }).click()
    await expect(page.getByLabel('承認する返信テンプレート').first()).toHaveValue(answer)
    // Nothing is published by opening the draft.
    expect(writes.filter(w => w.path.endsWith('/faqs'))).toEqual([])
  })
}

for (const width of [375, 390]) {
  test(`uses a checked host answer as an unpublished same-property FAQ draft and retains inputs on conflict at ${width}px`, async ({
    page,
  }, testInfo) => {
    const writes = await apiFixture(page)
    await page.setViewportSize({ width, height: 844 })
    const answer = 'Used towels go in the basket. If the basket is full, leave them beside it.'
    const source = {
      inboxId: '88888888-8888-4888-8888-888888888888',
      noticeId: '99999999-9999-4999-8999-999999999999',
      sourceKey: 'A'.repeat(43),
      noticeKey: 'B'.repeat(43),
    }
    await page.route('**/api/inbox/wifi/faq-learning', route =>
      route.fulfill({
        json: {
          propertyId: property.id,
          propertyName: property.name,
          state: 'deferred',
          reason: 'not_reusable',
          question: 'Where should used towels go?',
          hostReplies: [{ text: answer, sentAt: 1000 }],
          faqIds: [],
          currentFaqIds: [],
          source,
          candidate: { language: 'en', question: 'Where should used towels go?', answer },
        },
      }),
    )
    await page.goto('/')
    await openInquiry(page, 'wifi')
    await page.getByText('ホスト回答を次にも使う', { exact: true }).click()
    await expect(page.getByText(answer, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'FAQの下書きを作る', exact: true }).click()
    await expect(page.getByRole('heading', { name: '物件とFAQ', exact: true })).toBeVisible()
    await expect(page.getByText('ホスト回答から作った未公開のFAQ候補', { exact: true })).toBeVisible()
    await expect(page.getByLabel('承認する返信テンプレート').first()).toHaveValue(answer)
    expect(writes.filter(w => w.path.endsWith('/faqs'))).toEqual([])
    await page.getByRole('button', { name: 'FAQを承認して公開' }).click()
    expect(writes.filter(w => w.path.endsWith('/faqs'))).toEqual([])
    await page.getByLabel('全てのテンプレートと自動送信許可を確認しました。').check()
    await page.getByLabel('この回答を、この物件の通常ルールとして再利用できます').check()
    await page.getByLabel('回答に適用条件を残し、個別の許可や個人情報を含めていません').check()
    let posted: any = null
    await page.route('**/api/properties/' + property.id + '/faqs', route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      posted = route.request().postDataJSON()
      return route.fulfill({ status: 409, json: { error: 'faq_source_changed' } })
    })
    await page.getByRole('button', { name: 'FAQを承認して公開' }).click()
    await expect.poll(() => posted?.learningSource).toEqual(source)
    await expect(page.locator('#notice')).toContainText('候補の原文が更新されたか')
    await expect(page.getByLabel('承認する返信テンプレート').first()).toHaveValue(answer)
    await page.screenshot({ path: testInfo.outputPath('faq-candidate.png'), fullPage: true })
  })

  test(`mobile reply keeps the primary action near the question and completes only the selected inquiry at ${width}px`, async ({
    page,
  }, testInfo) => {
    await apiFixture(page)
    await page.setViewportSize({ width, height: 844 })
    let done = false,
      copied = '',
      handled = 0
    await serveInbox(page, () => [
      {
        ...inbox[0],
        status: done ? 'closed' : 'draft_only',
        content: {
          ...inbox[0].content!,
          subject: '長い通知件名'.repeat(40),
          airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/999',
        },
      },
    ])
    await page.route('**/api/inbox/wifi/handled', route => {
      handled++
      done = true
      return route.fulfill({ json: { updated: true } })
    })
    await page.goto('/')
    await openInquiry(page, 'wifi')
    const copy = page.getByRole('button', { name: '返信案をコピー', exact: true })
    expect((await copy.boundingBox())!.y).toBeLessThan(844 * 2)
    await expect(page.getByText('メールの本文を見る', { exact: true })).toBeVisible()
    await expect(
      page.locator('details').filter({ has: page.getByText('メールの本文を見る', { exact: true }) }),
    ).not.toHaveAttribute('open', '')
    await page.exposeFunction('recordSyntheticCopy', (text: string) => {
      copied = text
    })
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            await (window as unknown as { recordSyntheticCopy: (text: string) => Promise<void> }).recordSyntheticCopy(
              text,
            )
          },
        },
      }),
    )
    await copy.click()
    await expect.poll(() => copied).toBe('Wi-Fi: Synthetic Guest')
    const link = page.getByRole('link', { name: 'Airbnbで返信する（会話を開く）' })
    await expect(link).toHaveAttribute('href', 'https://www.airbnb.com/hosting/thread/999')
    expect(handled).toBe(0)
    await page.screenshot({ path: testInfo.outputPath('reply-mobile.png'), fullPage: true })
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '対応済みにする', exact: true }).click()
    await expect.poll(() => handled).toBe(1)
    await expect(page.getByText('いま対応する仕事はありません。', { exact: false })).toBeVisible()
  })
}

test('opens a later saved record from an old notification and completes only the old inquiry', async ({ page }) => {
  await apiFixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  const oldId = '77777777-7777-4777-8777-777777777777',
    laterId = '88888888-8888-4888-8888-888888888888'
  let oldClosed = false
  const handled: string[] = []
  await serveInbox(page, () => [
    { ...inbox[0], id: oldId, status: oldClosed ? 'closed' : 'draft_only' },
    {
      ...inbox[0],
      id: laterId,
      status: 'review',
      reason: 'semantic_faq_missing',
      content: { ...inbox[0].content!, subject: '後から届いた別の質問', draft: '' },
    },
  ])
  await page.route('**/api/inbox/' + oldId + '/conversation', route =>
    route.fulfill({
      json: {
        entries: [],
        newer: [{ id: laterId, receivedAt: 2000, status: 'review' }],
        truncated: false,
        unreadable: 0,
      },
    }),
  )
  await page.route('**/api/inbox/' + oldId + '/handled', route => {
    handled.push(oldId)
    oldClosed = true
    return route.fulfill({ json: { updated: true } })
  })
  await page.goto('/?inbox=' + oldId)
  await expect(
    page.getByText('この通知より後に受信した保存記録があります。別の質問への対応も確認してください。', { exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: /の後の記録を確認/ }).click()
  await expect(page).toHaveURL(new RegExp('inbox=' + laterId))
  await expect(page.locator('.detail-head')).toContainText('後から届いた別の質問')
  expect(handled).toEqual([])
  await page.goBack()
  await expect(page).toHaveURL(new RegExp('inbox=' + oldId))
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '対応済みにする', exact: true }).click()
  await expect.poll(() => handled).toEqual([oldId])
  await expect(page.locator('.inquiry-row')).toHaveCount(1)
  await expect(page.locator('.inquiry-row')).toHaveAttribute('data-id', laterId)
})

for (const outcome of [200, 500, 409]) {
  test(`preserves typing during a delayed draft save with HTTP ${outcome}`, async ({ page }) => {
    await apiFixture(page)
    let stored = inbox[0].content!.draft,
      posted = '',
      release!: () => void
    const waiting = new Promise<void>(resolve => {
      release = resolve
    })
    await serveInbox(page, () => [{ ...inbox[0], content: { ...inbox[0].content!, draft: stored } }])
    await page.route('**/api/inbox/wifi/draft', async route => {
      const submitted = route.request().postDataJSON().body
      posted = submitted
      await waiting
      if (outcome === 200) stored = submitted
      await route.fulfill({
        status: outcome,
        json: outcome === 200 ? { updated: true } : { error: outcome === 409 ? 'version_conflict' : 'request_failed' },
      })
    })
    await page.goto('/')
    await openInquiry(page, 'wifi')
    const before = '最初に保存を押した文面A',
      after = before + '。保存中に追記した文面B'
    await reply(page).fill(before)
    const save = page.getByRole('button', { name: '下書きを保存', exact: true })
    await save.click()
    await expect.poll(() => posted).toBe(before)
    await expect(save).toBeDisabled()
    await reply(page).fill(after)
    release()
    await expect(save).toBeEnabled()
    await expect(reply(page)).toHaveValue(after)
    await expect(page.getByText('編集中・未保存', { exact: true })).toBeVisible()
    if (outcome === 200) await expect(page.locator('#notice')).toContainText('保存中に追加した編集は未保存です')
    let warned = false
    page.once('dialog', dialog => {
      warned = true
      return dialog.dismiss()
    })
    await page.getByRole('button', { name: '← 仕事の一覧へ' }).click()
    expect(warned).toBe(true)
    await expect(reply(page)).toHaveValue(after)
    await expect(page).toHaveURL(/inbox=wifi/)
    if (outcome === 200) {
      expect(stored).toBe(before)
      await save.click()
      await expect.poll(() => stored).toBe(after)
      await expect(reply(page)).toHaveValue(after)
      await expect(page.getByText('編集中・未保存', { exact: true })).toHaveCount(0)
    } else expect(stored).toBe(inbox[0].content!.draft)
  })
}

for (const width of [375, 390])
  for (const state of ['japanese_original', 'provider_translation', 'missing', 'source_review'] as const) {
    test(`question fallback and source recovery ${state} at ${width}px`, async ({ page }, testInfo) => {
      const writes = await apiFixture(page)
      await page.setViewportSize({ width, height: 844 })
      const text = 'Wi-Fiの接続情報を教えてもらえますか？'
      const reading =
        state === 'missing'
          ? null
          : {
              source:
                state === 'japanese_original' ? ('japanese_original' as const) : ('provider_translation' as const),
              text,
            }
      await serveInbox(page, [
        { ...inbox[0], brief: null, focus: null, reading, sourceReviewRequired: state === 'source_review' },
      ])
      await page.goto('/')
      await openInquiry(page, 'wifi')
      const question = page
        .locator('section.card')
        .filter({ has: page.getByRole('heading', { name: 'ゲストの質問', exact: true }) })
      if (reading) {
        await expect(question.getByText(text, { exact: true })).toBeVisible()
        await expect(question.getByText(/要約ではありません/)).toBeVisible()
      } else {
        await expect(
          question.getByText('質問の要点を表示できません。原文で内容を確認してください。', { exact: true }),
        ).toBeVisible()
        await expect(question.getByRole('button', { name: '原文で質問を確認', exact: true })).toBeVisible()
      }
      const replyCard = page
        .locator('section.card')
        .filter({ has: page.getByRole('heading', { name: '返信案', exact: true }) })
      const copy = replyCard.getByRole('button', { name: '返信案をコピー', exact: true })
      if (state === 'source_review') {
        await expect(copy).toBeDisabled()
        const warning = replyCard.getByText('原文と日本語訳の読み分けを更新しました。', { exact: false })
        await expect(warning).toBeVisible()
        expect((await warning.boundingBox())!.y).toBeLessThan((await copy.boundingBox())!.y)
      } else await expect(copy).toBeEnabled()
      await noPageOverflow(page)
      await page.screenshot({ path: testInfo.outputPath(`question-${state}-${width}.png`), fullPage: true })
      if (state === 'missing' || state === 'source_review') {
        await page
          .getByRole('button', { name: state === 'missing' ? '原文で質問を確認' : '原文と日本語訳を確認', exact: true })
          .click()
        const summary = page
          .locator('details > summary')
          .filter({ hasText: reading ? '原文と日本語訳を見る' : 'メールの本文を見る' })
        await expect(summary).toBeFocused()
        await expect(summary.locator('..')).toHaveAttribute('open', '')
      }
      expect(writes).toEqual([])
    })
  }

test('keeps the priority cursor while paging, opening and returning to a work item', async ({ page }) => {
  await apiFixture(page)
  const nextId = '88888888-8888-4888-8888-888888888888',
    beforeId = '99999999-9999-4999-8999-999999999999'
  const searches: string[] = []
  await serveInbox(page, [{ ...inbox[0], id: nextId }])
  await page.route(/\/api\/inbox(?:\?|$)/, route => {
    const query = new URL(route.request().url()).searchParams
    searches.push(query.toString())
    return route.fulfill({
      json: query.has('before')
        ? {
            items: [{ ...inbox[0], id: nextId }],
            next: null,
            scope: 'page',
          }
        : { items: [inbox[1]], next: { time: 1000, id: beforeId, urgent: 1 }, scope: 'page' },
    })
  })
  await page.goto('/')
  await page.getByRole('button', { name: '以前の仕事を表示', exact: true }).click()
  await expect(page).toHaveURL(/beforeUrgent=1/)
  await openInquiry(page, nextId)
  await expect(page).toHaveURL(/beforeUrgent=1/)
  await page.getByRole('button', { name: '← 仕事の一覧へ', exact: true }).click()
  await expect(page.locator('.inquiry-row')).toHaveAttribute('data-id', nextId)
  await page.reload()
  await expect(page.locator('.inquiry-row')).toHaveAttribute('data-id', nextId)
  expect(
    searches.filter(s => s.includes('before=')).every(s => new URLSearchParams(s).get('beforeUrgent') === '1'),
  ).toBe(true)
})

for (const outcome of [200, 500, 409]) {
  test(`locks all FAQ candidate edits during delayed publication and restores failures: HTTP ${outcome}`, async ({
    page,
  }) => {
    await apiFixture(page)
    const answer = 'Used towels go in the basket. If the basket is full, leave them beside it.'
    const source = {
      inboxId: '88888888-8888-4888-8888-888888888888',
      noticeId: '99999999-9999-4999-8999-999999999999',
      sourceKey: 'A'.repeat(43),
      noticeKey: 'B'.repeat(43),
    }
    await page.route('**/api/inbox/wifi/faq-learning', route =>
      route.fulfill({
        json: {
          propertyId: property.id,
          propertyName: property.name,
          state: 'deferred',
          reason: 'not_reusable',
          question: 'Where should used towels go?',
          hostReplies: [{ text: answer, sentAt: 1000 }],
          faqIds: [],
          currentFaqIds: [],
          source,
          candidate: { language: 'en', question: 'Where should used towels go?', answer },
        },
      }),
    )
    let release!: () => void,
      posted: any = null,
      stored = [faq]
    const waiting = new Promise<void>(resolve => {
      release = resolve
    })
    await page.route('**/api/properties/' + property.id + '/faqs', async route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { faqs: stored, revision: 1 } })
      posted = route.request().postDataJSON()
      await waiting
      if (outcome === 200) stored = posted.faqs
      return route.fulfill({
        status: outcome,
        json: outcome === 200 ? { revision: 2 } : { error: outcome === 409 ? 'faq_source_changed' : 'request_failed' },
      })
    })
    await page.goto('/')
    await openInquiry(page, 'wifi')
    await page.getByText('ホスト回答を次にも使う', { exact: true }).click()
    await page.getByRole('button', { name: 'FAQの下書きを作る', exact: true }).click()
    const template = page.getByLabel('承認する返信テンプレート').first()
    await template.fill(answer)
    await page.getByLabel('全てのテンプレートと自動送信許可を確認しました。').check()
    await page.getByLabel('この回答を、この物件の通常ルールとして再利用できます').check()
    await page.getByLabel('回答に適用条件を残し、個別の許可や個人情報を含めていません').check()
    await page.getByRole('button', { name: 'FAQを承認して公開', exact: true }).click()
    await expect.poll(() => posted?.faqs[0].template).toBe(answer)
    const form = page.getByRole('heading', { name: '2. FAQテンプレートを承認', exact: true }).locator('..')
    await expect
      .poll(() =>
        form
          .locator('input,select,textarea,button')
          .evaluateAll(nodes => nodes.every(node => (node as HTMLInputElement).disabled)),
      )
      .toBe(true)
    await expect(template).toBeDisabled()
    await page.keyboard.type('Condition added while publishing')
    await expect(template).toHaveValue(answer)
    await expect(page.locator('#notice')).toContainText('完了まで編集を停止しています')
    release()
    if (outcome === 200) {
      await expect(page.locator('#notice')).toContainText('FAQを公開しました。')
      await expect(page.getByText('ホスト回答から作った未公開のFAQ候補', { exact: true })).toHaveCount(0)
      expect(stored[0].template).toBe(answer)
    } else {
      await expect(template).toBeEnabled()
      await expect(template).toHaveValue(answer)
      await expect(page.getByText('ホスト回答から作った未公開のFAQ候補', { exact: true })).toBeVisible()
      await template.fill(answer + ' Please ask the host if both options are unavailable.')
      await expect(template).toHaveValue(answer + ' Please ask the host if both options are unavailable.')
    }
  })
}

const responseQa = process.env.STAY_INBOX_RESPONSE_QA_DIR

for (const width of [375, 390, 1280])
  test(`response startup and host reply states stay clear at ${width}px`, async ({ page }, testInfo) => {
    const writes = await apiFixture(page)
    await page.setViewportSize({ width, height: 900 })
    if (responseQa) mkdirSync(responseQa, { recursive: true })
    const shot = (name: string) => (responseQa ? responseQa + '/' + name : testInfo.outputPath(name))
    let releaseMe!: () => void, releaseAux!: () => void
    const meGate = new Promise<void>(resolve => {
      releaseMe = resolve
    })
    const auxGate = new Promise<void>(resolve => {
      releaseAux = resolve
    })
    let auth: 'pending' | 'ready' | 'failed' = 'pending'
    await page.route('**/api/me', async route => {
      if (auth === 'pending') await meGate
      return auth === 'failed'
        ? route.fulfill({ status: 503, json: { error: 'unavailable' } })
        : route.fulfill({ json: me })
    })
    await page.route('**/api/properties', async route => {
      await auxGate
      return route.fulfill({ json: [property] })
    })
    await page.route('**/api/status', async route => {
      await auxGate
      return route.fulfill({
        json: { ...status, inbox: { ...status.inbox, replyUndetected: 1, replyAwaitingConfirmation: 1 } },
      })
    })
    await page.addInitScript(() => {
      const record = window as unknown as { loginSeen: boolean }
      record.loginSeen = false
      new MutationObserver(() => {
        if (document.querySelector('.login a[href="/auth/login"]')) record.loginSeen = true
      }).observe(document, { childList: true, subtree: true })
    })
    await page.goto('/')
    await expect(page.getByText('接続を確認しています…', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toHaveCount(0)
    await noPageOverflow(page)
    await page.screenshot({ path: shot(`auth-pending-${width}.png`), fullPage: true })
    auth = 'ready'
    releaseMe()
    await expect(page.locator('.inquiry-row[data-id="wifi"]')).toBeVisible()
    await expect(page.getByText('受付状況を確認しています…', { exact: true })).toBeVisible()
    await expect(page.getByText('物件名を確認中', { exact: true }).first()).toBeVisible()
    expect(await page.evaluate(() => (window as unknown as { loginSeen: boolean }).loginSeen)).toBe(false)
    await page.screenshot({ path: shot(`aux-pending-${width}.png`), fullPage: true })
    releaseAux()
    await expect(page.getByText(property.name, { exact: true }).first()).toBeVisible()
    const received: InboxDto = {
      ...inbox[0],
      status: 'review',
      reason: 'semantic_faq_missing',
      reading: { source: 'japanese_original', text: '再起動しましたが、まだ接続できません。' },
      work: { kind: 'host_reply', label: '返信済み・確認待ち', nextAction: '残る質問・対応を確認してください。' },
      content: {
        subject: 'Wi-Fiの接続を確認',
        body: '再起動しましたが、まだ接続できません。',
        draft: '',
        airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/12345',
      },
      hostReplyCandidate: {
        receivedAt: Date.now(),
        assessed: true,
        canRetry: false,
        matches: [{ question: '接続できない状況の確認', status: 'unanswered' }],
        hostReplies: [{ sentAt: Date.now(), text: '表示されるネットワーク名を教えてください。' }],
      },
    }
    await page.route('**/api/inbox/wifi', route => route.fulfill({ json: received }))
    await openInquiry(page, 'wifi')
    await expect(page.getByText('返信済み・確認待ち', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Airbnbで会話を確認', exact: true })).toBeVisible()
    await expect(page.getByText('未回答', { exact: true })).toBeVisible()
    await expect(page.getByText('ホスト返信の原文を確認（1通）')).toBeVisible()
    await noPageOverflow(page)
    await page.screenshot({ path: shot(`host-received-${width}.png`), fullPage: true })
    const closed = {
      ...received,
      reading: { source: 'japanese_original', text: 'チェックアウトは何時ですか？' },
      content: {
        ...received.content!,
        subject: 'チェックアウト時刻の確認',
        body: 'チェックアウトは何時ですか？',
        draft: 'チェックアウトは10時です。',
      },
      status: 'closed',
      reason: 'host_reply_coverage_confirmed',
      work: { kind: 'done', label: '返信検知・自動対応済み', nextAction: '記録を確認できます。' },
      hostReplyCandidate: null,
    }
    await page.route('**/api/inbox/wifi', route => route.fulfill({ json: closed }))
    await page.reload()
    await openInquiry(page, 'wifi')
    await expect(page.getByText('返信検知・自動対応済み', { exact: true })).toBeVisible()
    await expect(
      page.getByText('受信したホスト返信を質問と照合し、残る回答・対応がないため、自動で対応済みにしました。'),
    ).toBeVisible()
    await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toHaveCount(0)
    await noPageOverflow(page)
    await page.screenshot({ path: shot(`host-closed-${width}.png`), fullPage: true })
    auth = 'failed'
    await page.reload()
    await expect(page.getByRole('button', { name: '再試行', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toHaveCount(0)
    await noPageOverflow(page)
    await page.screenshot({ path: shot(`auth-failure-${width}.png`), fullPage: true })
    auth = 'ready'
    await page.getByRole('button', { name: '再試行', exact: true }).click()
    await expect(
      page.getByRole('button', { name: '← 仕事の一覧へ', exact: true }).or(page.locator('.inquiry-row').first()),
    ).toBeVisible()
    expect(writes).toEqual([])
  })

for (const state of ['unauthorized', 'forbidden', 'network', 'invalid-json', 'invalid-user'] as const)
  test(`startup distinguishes ${state} from an authenticated session`, async ({ page }) => {
    await apiFixture(page)
    await page.route('**/api/me', route => {
      if (state === 'network') return route.abort('timedout')
      if (state === 'unauthorized') return route.fulfill({ status: 401, json: { error: 'authentication_required' } })
      if (state === 'forbidden') return route.fulfill({ status: 403, json: { error: 'forbidden' } })
      if (state === 'invalid-json') return route.fulfill({ contentType: 'application/json', body: '{' })
      return route.fulfill({ json: { ...me, organizations: null } })
    })
    await page.goto('/')
    if (state === 'unauthorized') {
      await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: '別のGoogleアカウントでログイン' })).toHaveAttribute(
        'href',
        '/auth/login?account=choose',
      )
    } else {
      await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toHaveCount(0)
      await expect(
        page.getByRole('button', { name: state === 'forbidden' ? 'もう一度確認' : '再試行', exact: true }),
      ).toBeVisible()
    }
  })

test('late auxiliary results do not replace another screen or an unsaved reply', async ({ page }) => {
  await apiFixture(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  await page.route('**/api/properties', async route => {
    await gate
    return route.fulfill({ json: [property] })
  })
  await page.route('**/api/status', async route => {
    await gate
    return route.fulfill({ status: 503, json: { error: 'unavailable' } })
  })
  await page.goto('/')
  await expect(page.locator('.inquiry-row[data-id="wifi"]')).toBeVisible()
  await openInquiry(page, 'wifi')
  const draft = page.getByLabel('返信案（送信前に全文を確認してください）')
  await draft.fill('編集した文面を保持します')
  release()
  await expect(page.getByRole('heading', { name: property.name, exact: true })).toBeVisible()
  await expect(draft).toHaveValue('編集した文面を保持します')
  await expect(page.getByText('受付状況を取得できません。新しい問い合わせはAirbnbでも確認してください。')).toHaveCount(
    0,
  )
})

test('a delayed property check keeps sending disabled until the current permission is available', async ({ page }) => {
  await apiFixture(page, { send: true })
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  await page.route('**/api/properties', async route => {
    await gate
    return route.fulfill({ json: [{ ...property, mode: 'manual' }] })
  })
  await page.goto('/')
  await openInquiry(page, 'wifi')
  const send = page.getByRole('button', { name: '確認して元スレッドへ送信', exact: true })
  await expect(send).toBeDisabled()
  release()
  await expect(send).toBeEnabled()
})

test('returning to a clean inbox refreshes once while edited details stay unchanged', async ({ page }) => {
  await apiFixture(page)
  let reads = 0
  await page.route(/\/api\/inbox(?:\?|$)/, route => {
    reads++
    return route.fulfill({ json: inbox })
  })
  const visibility = async (state: 'visible' | 'hidden') =>
    page.evaluate(value => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value })
      document.dispatchEvent(new Event('visibilitychange'))
    }, state)
  await page.goto('/')
  await expect(page.locator('.inquiry-row[data-id="wifi"]')).toBeVisible()
  expect(reads).toBe(1)
  await visibility('hidden')
  await visibility('visible')
  await expect.poll(() => reads).toBe(2)
  await openInquiry(page, 'wifi')
  const draft = page.getByLabel('返信案（送信前に全文を確認してください）')
  await draft.fill('未保存の入力')
  await visibility('hidden')
  await visibility('visible')
  await expect(draft).toHaveValue('未保存の入力')
  expect(reads).toBe(2)
})

test('startup times out with retry instead of leaving a login or permanent loader', async ({ page }) => {
  test.setTimeout(25000)
  await apiFixture(page)
  await page.route('**/api/me', async () => {
    await new Promise(() => {})
  })
  await page.goto('/')
  await expect(page.getByText('接続を確認しています…', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '再試行', exact: true })).toBeVisible({ timeout: 18000 })
  await expect(page.getByRole('link', { name: 'Googleでログイン', exact: true })).toHaveCount(0)
})

test('without JavaScript the initial page explains how to resume', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: 'http://127.0.0.1:8794' })
  const page = await context.newPage()
  await page.goto('/')
  await expect(page.getByText('画面が表示されない場合は、JavaScriptを有効にして再読み込みしてください。')).toBeVisible()
  await expect(page.getByRole('link', { name: '再読み込み', exact: true })).toHaveAttribute('href', '/')
  await context.close()
})

test('auxiliary failure preserves work and retries only the failed status area', async ({ page }) => {
  await apiFixture(page)
  let statusReads = 0,
    inboxReads = 0
  await page.route('**/api/properties', route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
  await page.route('**/api/status', route => {
    statusReads++
    return statusReads === 1
      ? route.fulfill({ status: 503, json: { error: 'unavailable' } })
      : route.fulfill({ json: status })
  })
  await page.route(/\/api\/inbox(?:\?|$)/, route => {
    inboxReads++
    return route.fulfill({ json: inbox })
  })
  await page.goto('/')
  await expect(page.locator('.inquiry-row[data-id="wifi"]')).toBeVisible()
  await expect(page.getByText('物件名を取得できません', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '再確認', exact: true }).click()
  await expect(page.getByText('受付状況を取得できません。新しい問い合わせはAirbnbでも確認してください。')).toHaveCount(
    0,
  )
  expect(statusReads).toBe(2)
  expect(inboxReads).toBe(1)
})

test('work summary only shows reply subdivisions that cover the returned open work', async ({ page }) => {
  await apiFixture(page)
  let complete = true
  await page.route('**/api/status', route =>
    route.fulfill({
      json: { ...status, inbox: { ...status.inbox, replyUndetected: complete ? 1 : 5, replyAwaitingConfirmation: 1 } },
    }),
  )
  await page.route('**/api/inbox-metrics', route =>
    route.fulfill({
      json: {
        ...metrics,
        counts: { ...metrics.counts, replyUndetected: complete ? 1 : 5, replyAwaitingConfirmation: 1 },
      },
    }),
  )
  await page.goto('/?view=status')
  await expect(page.getByText('返信未検知 1件 / 返信済み・確認待ち 1件', { exact: true }).first()).toBeVisible()
  await expect(
    page.getByText('返信未検知は、Airbnbでの未返信を断定する件数ではありません。', { exact: true }).first(),
  ).toBeVisible()
  complete = false
  await page.reload()
  await expect(page.getByRole('heading', { name: '受付状況', exact: true })).toBeVisible()
  await expect(page.getByText(/返信未検知 \d+件 \/ 返信済み・確認待ち \d+件/)).toHaveCount(0)
})

const cohostId = '77777777-7777-4777-8777-777777777777'
const sharedId = '88888888-8888-4888-8888-888888888888'
const initialSharedWork = (): SharedWorkDto => ({
  state: 'pending',
  assigneeId: null,
  assigneeLabel: null,
  note: '提出先で内容の確認が必要か確認する',
  revision: 1,
  updatedAt: 2000,
  updatedBy: null,
  origin: 'submission_review',
})
type SharedModel = {
  work: SharedWorkDto | null
  conflict?: boolean
  failGet?: boolean
  writes: Record<string, unknown>[]
}
async function sharedFixture(
  page: Page,
  model: SharedModel,
  userId = me.userId,
  role: MeDto['role'] = 'owner',
  record = true,
) {
  await apiFixture(page, { role })
  await page.route('**/api/me', route => route.fulfill({ json: { ...me, userId, role } }))
  const item = (): InboxDto => ({
    ...inbox[0],
    id: sharedId,
    status: 'review',
    reason: record ? 'no_request_detected' : 'semantic_faq_missing',
    content: {
      subject: record ? 'フォームの提出について' : 'チェックアウト時刻',
      body: record ? '登録フォームに入力しました。' : '何時にチェックアウトですか？',
      draft: '',
    },
    reading: {
      source: 'japanese_original',
      text: record ? '登録フォームに入力しました。' : '何時にチェックアウトですか？',
    },
    sharedWork: model.work,
    work:
      model.work?.state !== 'done' && model.work
        ? {
            kind: 'check',
            label: record ? '返信不要・確認作業あり' : '確認が必要',
            nextAction: '提出先等で必要な確認を行ってください。',
          }
        : {
            kind: record ? 'record' : 'check',
            label: record ? '返信不要の連絡' : '確認が必要',
            nextAction: '内容を確認してください。',
          },
  })
  await serveInbox(page, () => [item()])
  const response = (): SharedWorkResponseDto => ({
    work: model.work,
    members: [
      { userId: me.userId, label: 'ホストA', role: 'owner' },
      { userId: cohostId, label: 'ホストB', role: 'reviewer' },
    ],
  })
  await page.route('**/api/inbox/' + sharedId + '/shared-work', route => {
    if (route.request().method() === 'GET')
      return route.fulfill({
        status: model.failGet ? 503 : 200,
        json: model.failGet ? { error: 'unavailable' } : response(),
      })
    const body = route.request().postDataJSON()
    model.writes.push(body)
    if (model.conflict || body.expectedRevision !== (model.work?.revision ?? 0))
      return route.fulfill({ status: 409, json: { error: 'shared_work_changed' } })
    const previous = model.work ?? { ...initialSharedWork(), origin: 'manual' as const, revision: 0 }
    model.work = {
      ...previous,
      note: body.note ?? previous.note,
      revision: previous.revision + 1,
      updatedAt: Date.now(),
      updatedBy: userId,
    }
    if (body.action === 'save' && previous.state === 'done') model.work.state = 'pending'
    if (body.action === 'claim')
      Object.assign(model.work, {
        state: 'in_progress',
        assigneeId: userId,
        assigneeLabel: userId === me.userId ? 'ホストA' : 'ホストB',
      })
    if (body.action === 'handoff')
      Object.assign(model.work, { state: 'handoff', assigneeId: body.assigneeId, assigneeLabel: 'ホストB' })
    if (body.action === 'release')
      Object.assign(model.work, { state: 'pending', assigneeId: null, assigneeLabel: null })
    if (body.action === 'complete') model.work.state = 'done'
    return route.fulfill({ json: response() })
  })
  return item
}
const sharedCard = (page: Page) =>
  page.locator('section.card').filter({ has: page.getByRole('heading', { name: '担当と確認作業', exact: true }) })
for (const width of [375, 390, 1280])
  test(`shared confirmation work is handed over between two hosts at ${width}px`, async ({
    page,
    context,
  }, testInfo) => {
    const model: SharedModel = { work: initialSharedWork(), writes: [] }
    await sharedFixture(page, model)
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/')
    await expect(page.locator('.inquiry-row').getByText('業務確認の要否を確認')).toBeVisible()
    await openInquiry(page, sharedId)
    await expect(page.getByRole('heading', { name: '返信不要・確認作業あり' })).toBeVisible()
    const claim = sharedCard(page).getByRole('button', { name: '自分が引き受ける', exact: true })
    expect((await claim.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    if (width === 375) {
      await claim.focus()
      await page.keyboard.press('Enter')
    } else await claim.click()
    await expect(sharedCard(page).getByText('対応中：あなた', { exact: true })).toBeVisible()
    const memo = sharedCard(page).getByLabel('次に行うこと・確認メモ')
    await memo.fill('ホストB：提出先で内容を照合してから完了してください。')
    await sharedCard(page).getByRole('button', { name: 'メモを保存', exact: true }).click()
    await sharedCard(page).getByLabel('引継ぎ先').selectOption(cohostId)
    await sharedCard(page).getByRole('button', { name: '引き継ぐ', exact: true }).click()
    await expect(sharedCard(page).getByText('引継ぎ待ち：ホストB', { exact: true })).toBeVisible()
    await expect(sharedCard(page).getByRole('button', { name: '自分が引き受ける', exact: true })).toHaveCount(0)
    await noPageOverflow(page)
    const disabledHandoff = sharedCard(page).getByRole('button', { name: '引き継ぐ', exact: true })
    await disabledHandoff.hover({ force: true })
    expect(await disabledHandoff.evaluate(node => getComputedStyle(node).color)).not.toBe(
      await disabledHandoff.evaluate(node => getComputedStyle(node).backgroundColor),
    )
    await page.evaluate(() => window.scrollTo(0, 0))
    const qaDir = process.env.STAY_INBOX_P1_QA_DIR
    if (qaDir) mkdirSync(qaDir, { recursive: true })
    await page.screenshot({
      path: qaDir ? `${qaDir}/handoff-${width}.png` : testInfo.outputPath(`handoff-${width}.png`),
      fullPage: true,
    })
    const peer = await context.newPage()
    await peer.route('**/*', route =>
      new URL(route.request().url()).origin === 'http://127.0.0.1:8794'
        ? route.continue()
        : route.abort('blockedbyclient'),
    )
    await sharedFixture(peer, model, cohostId, 'reviewer')
    await peer.setViewportSize({ width, height: 900 })
    await peer.goto('/?inbox=' + sharedId)
    await sharedCard(peer).getByRole('button', { name: '自分が引き受ける', exact: true }).click()
    await expect(sharedCard(peer).getByText('対応中：あなた', { exact: true })).toBeVisible()
    peer.once('dialog', dialog => dialog.accept())
    await sharedCard(peer).getByRole('button', { name: '確認作業を完了', exact: true }).click()
    await expect(sharedCard(peer).getByText('確認作業は完了しています。', { exact: true })).toBeVisible()
    await expect(peer.getByRole('heading', { name: '返信不要の連絡', exact: true })).toBeVisible()
    await noPageOverflow(peer)
    expect(model.work?.state).toBe('done')
    expect(model.writes.map(write => write.action)).toEqual(['claim', 'save', 'handoff', 'claim', 'complete'])
    await peer.getByRole('button', { name: '← 仕事の一覧へ', exact: true }).click()
    await expect(peer.locator('.inquiry-row')).toHaveCount(0)
    await peer.getByRole('button', { name: '連絡・記録', exact: true }).click()
    await expect(peer.locator('.inquiry-row[data-id="' + sharedId + '"]')).toBeVisible()
    await peer.close()
  })

test('shared work conflicts retain the memo and require reading the changed assignment', async ({ page }) => {
  const model: SharedModel = { work: initialSharedWork(), writes: [], conflict: true }
  await sharedFixture(page, model, me.userId, 'owner', false)
  await page.goto('/?inbox=' + sharedId)
  const card = sharedCard(page)
  await card.getByLabel('次に行うこと・確認メモ').fill('編集中の確認メモ')
  await card.getByRole('button', { name: '自分が引き受ける', exact: true }).click()
  await expect(
    card.getByText('他の人が担当・作業を更新しました。入力したメモは残しています。最新の状態を確認してください。'),
  ).toBeVisible()
  await expect(card.getByLabel('次に行うこと・確認メモ')).toHaveValue('編集中の確認メモ')
  await expect(card.getByRole('button', { name: 'メモを保存', exact: true })).toBeDisabled()
  await expect(card.getByRole('button', { name: '自分が引き受ける', exact: true })).toBeDisabled()
  model.work = {
    ...initialSharedWork(),
    state: 'in_progress',
    assigneeId: cohostId,
    assigneeLabel: 'ホストB',
    note: '他の人が保存した次の作業',
    revision: 2,
  }
  model.conflict = false
  await card.getByRole('button', { name: '最新の状態を確認', exact: true }).click()
  await expect(card.getByText('対応中：ホストB', { exact: true })).toBeVisible()
  await expect(card.getByText('他の人が保存した次の作業', { exact: true })).toBeVisible()
  await expect(card.getByLabel('次に行うこと・確認メモ')).toHaveValue('編集中の確認メモ')
  await expect(card.getByRole('button', { name: '自分が引き受ける', exact: true })).toHaveCount(0)
  await card.getByRole('button', { name: 'メモを保存', exact: true }).click()
  expect(model.writes.at(-1)).toMatchObject({ action: 'save', expectedRevision: 2, note: '編集中の確認メモ' })
})

test('shared work retains unsaved notes across rejected navigation and leaves a later screen untouched', async ({
  page,
}) => {
  const model: SharedModel = { work: initialSharedWork(), writes: [] }
  await sharedFixture(page, model)
  await page.goto('/?inbox=' + sharedId)
  await sharedCard(page).getByLabel('次に行うこと・確認メモ').fill('保存していない作業')
  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: '← 仕事の一覧へ', exact: true }).click()
  await expect(sharedCard(page).getByLabel('次に行うこと・確認メモ')).toHaveValue('保存していない作業')
  expect(model.writes).toEqual([])
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '← 仕事の一覧へ', exact: true }).click()
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  await page.route('**/api/inbox/' + sharedId + '/shared-work', async route => {
    await gate
    await route.fulfill({ json: { work: model.work, members: [] } })
  })
  await openInquiry(page, sharedId)
  await nav(page, '使い方')
  release()
  await expect(page.getByRole('heading', { name: '毎日の使い方（3ステップ）', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '担当と確認作業', exact: true })).toHaveCount(0)
})

test('viewer can read shared work but cannot claim, edit or hand it off', async ({ page }) => {
  const model: SharedModel = { work: initialSharedWork(), writes: [] }
  await sharedFixture(page, model, 'viewer-user', 'viewer')
  await page.goto('/?inbox=' + sharedId)
  await expect(sharedCard(page).getByText(model.work!.note, { exact: true })).toBeVisible()
  await expect(sharedCard(page).getByRole('textbox')).toHaveCount(0)
  await expect(sharedCard(page).getByRole('button')).toHaveCount(0)
  expect(model.writes).toEqual([])
})

test('whole inquiry completion explicitly includes unfinished work and its revision', async ({ page }) => {
  const model: SharedModel = { work: initialSharedWork(), writes: [] }
  await sharedFixture(page, model, me.userId, 'owner', false)
  const handled: Record<string, unknown>[] = []
  await page.route('**/api/inbox/' + sharedId + '/handled', route => {
    handled.push(route.request().postDataJSON())
    return route.fulfill({ json: { updated: true } })
  })
  await page.goto('/?inbox=' + sharedId)
  const button = page.getByRole('button', { name: '対応済みにする', exact: true })
  await expect(button).toBeEnabled()
  page.once('dialog', dialog => {
    expect(dialog.message()).toContain('ゲストへの返信と、残る確認・手配を終えましたか')
    return dialog.dismiss()
  })
  await button.click()
  expect(handled).toEqual([])
  page.once('dialog', dialog => dialog.accept())
  await button.click()
  await expect
    .poll(() => handled)
    .toEqual([{ confirm: true, expectedSharedWorkRevision: 1, confirmSharedWorkDone: true }])
  expect(model.writes).toEqual([])
})

test('failed work reads keep whole completion disabled and allow an isolated retry', async ({ page }) => {
  const model: SharedModel = { work: initialSharedWork(), writes: [], failGet: true }
  await sharedFixture(page, model, me.userId, 'owner', false)
  await page.goto('/?inbox=' + sharedId)
  await expect(sharedCard(page).getByText('担当と確認作業を取得できません。再確認してください。')).toBeVisible()
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toBeDisabled()
  model.failGet = false
  await sharedCard(page).getByRole('button', { name: '再確認', exact: true }).click()
  await expect(sharedCard(page).getByLabel('次に行うこと・確認メモ')).toHaveValue(model.work!.note)
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toBeEnabled()
})

test('current intake extension requires consent and preserves the current revision', async ({ page }) => {
  const active = {
    ...betaState,
    revision: 3,
    enabled: true,
    active: true,
    startedAt: Date.now() - 86400000,
    endsAt: Date.now() + 6 * 86400000,
  }
  await betaFixture(page, active)
  const writes: Record<string, unknown>[] = []
  await page.route('**/api/beta/mailboxes/' + active.connectionId, route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { ...active, revision: 4, endsAt: active.endsAt + 14 * 86400000 } })
  })
  await page.goto('/?view=status')
  await page.getByText('現在の受付期間を延長', { exact: true }).click()
  await page.getByRole('button', { name: '受付期限を延長', exact: true }).click()
  expect(writes).toEqual([])
  await page.getByLabel('期限と使用数・上限を引き継ぐことを確認しました').check()
  await page.getByRole('button', { name: '受付期限を延長', exact: true }).click()
  await expect.poll(() => writes).toEqual([{ action: 'extend', expectedRevision: 3, days: 14, consent: true }])
})

test('increasing the intake read limit requires consent and retains the revision', async ({ page }) => {
  const active = {
    ...betaState,
    revision: 3,
    enabled: true,
    active: true,
    startedAt: Date.now() - 86400000,
    endsAt: Date.now() + 86400000,
    limits: { reads: 200, jev: 500, line: 70 },
  }
  await betaFixture(page, active)
  const writes: Record<string, unknown>[] = []
  await page.route('**/api/beta/mailboxes/' + active.connectionId, route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { ...active, revision: 4, limits: { ...active.limits, reads: 500 } } })
  })
  await page.goto('/?view=status')
  await page.getByText('メール本文の取得上限を増やす', { exact: true }).click()
  await page.getByLabel('新しいメール本文の取得上限').fill('500')
  await page.getByRole('button', { name: '取得上限を変更', exact: true }).click()
  expect(writes).toEqual([])
  await page.getByLabel('メールの取得上限を増やすことを確認しました').check()
  await page.getByRole('button', { name: '取得上限を変更', exact: true }).click()
  await expect
    .poll(() => writes)
    .toEqual([{ action: 'increase_reads', expectedRevision: 3, maxMessages: 500, consent: true }])
})

test('work summaries separate confirmation-only work from reply detection counts', async ({ page }) => {
  await apiFixture(page)
  let consistent = true
  await page.route('**/api/status', route =>
    route.fulfill({
      json: {
        ...status,
        inbox: {
          ...status.inbox,
          open: 3,
          replyUndetected: 1,
          replyAwaitingConfirmation: 1,
          actionOnly: consistent ? 1 : 2,
        },
      },
    }),
  )
  await page.route('**/api/inbox-metrics', route =>
    route.fulfill({
      json: {
        ...metrics,
        counts: {
          ...metrics.counts,
          open: 3,
          replyUndetected: 1,
          replyAwaitingConfirmation: 1,
          actionOnly: consistent ? 1 : 2,
        },
      },
    }),
  )
  await page.goto('/?view=status')
  await expect(
    page.getByText('返信未検知 1件 / 返信済み・確認待ち 1件 / 確認作業のみ 1件', { exact: true }).first(),
  ).toBeVisible()
  consistent = false
  await page.reload()
  await expect(page.getByRole('heading', { name: '受付状況', exact: true })).toBeVisible()
  await expect(page.getByText(/返信未検知 \d+件 \/ 返信済み・確認待ち \d+件/)).toHaveCount(0)
})

test('creating confirmation work starts at revision zero and saving never completes a reply', async ({ page }) => {
  const model: SharedModel = { work: null, writes: [] }
  await sharedFixture(page, model, me.userId, 'owner', false)
  await page.goto('/?inbox=' + sharedId)
  const card = sharedCard(page)
  await card.getByLabel('次に行うこと・確認メモ').fill('現地担当への手配を確認する')
  await card.getByRole('button', { name: '確認作業を残す', exact: true }).click()
  await expect(card.getByText('確認作業あり・未着手', { exact: true })).toBeVisible()
  expect(model.writes).toEqual([{ action: 'save', expectedRevision: 0, note: '現地担当への手配を確認する' }])
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toBeEnabled()
  await expect(card.getByRole('button', { name: '引き継ぐ', exact: true })).toBeDisabled()
})

test('verified guest resolution has its own completion and audit explanation', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/inbox/' + sharedId, route =>
    route.fulfill({
      json: {
        ...inbox[0],
        id: sharedId,
        status: 'closed',
        reason: 'guest_resolution_verified',
        content: {
          subject: '接続できるようになりました',
          body: 'Wi-Fiがつながりました。ありがとうございました。',
          draft: '',
        },
      },
    }),
  )
  await page.route('**/api/audit', route =>
    route.fulfill({
      json: [
        {
          id: 'reconciled-case',
          tenant_id: me.tenantId,
          created_at: 2000,
          event: 'operator_case_reconciled',
          result: 'guest_resolution_verified',
          actor_id: me.userId,
          faq_revision: null,
          config_revision: null,
          facts_revision: null,
          decision_json: null,
        },
      ],
    }),
  )
  await page.goto('/?inbox=' + sharedId)
  await expect(page.getByText('ゲストの解決報告を確認', { exact: true })).toBeVisible()
  await expect(page.getByText('ゲストの解決報告を確認して、対応済みに整理しました。', { exact: true })).toBeVisible()
  await expect(page.getByText('返信検知・自動対応済み', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '対応済みにする', exact: true })).toHaveCount(0)
  await nav(page, '監査記録')
  await expect(
    page.getByRole('cell', { name: '保存済みの会話を確認して整理 / ゲストの解決報告を確認', exact: true }),
  ).toBeVisible()
})

test('the audit names the reason LINE was skipped and opens the affected inquiry', async ({ page }) => {
  const writes = await apiFixture(page)
  const inquiry = inbox[0]
  await page.route('**/api/audit', route =>
    route.fulfill({
      json: [
        {
          id: 'line-skipped',
          tenant_id: me.tenantId,
          inbox_id: inquiry.id,
          created_at: 2000,
          event: 'notification_line_skipped',
          result: 'line_quota_check_failed',
          actor_id: 'system:notifications',
          faq_revision: null,
          config_revision: null,
          facts_revision: null,
          decision_json: JSON.stringify({ recipientId: 'synthetic-recipient', outcome: 'recipient_email_selected' }),
        },
      ],
    }),
  )
  await page.goto('/?view=audit')
  const record = page.getByRole('row', { name: /LINE配信を見送り .*LINE月間枠の照会に失敗/ })
  await expect(record).toBeVisible()
  await record.getByText('通知先と処理結果', { exact: true }).click()
  await expect(record.getByText(/recipient_email_selected/)).toBeVisible()
  await record.getByRole('button', { name: '問い合わせを開く' }).click()
  await expect(page).toHaveURL(new RegExp('[?&]inbox=' + inquiry.id))
  expect(writes).toEqual([])
})

test('explains the questions-only alpha policy on LINE notification settings', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/me', route =>
    route.fulfill({ json: { ...me, questionsOnlyLine: true, referenceRepliesAlpha: true } }),
  )
  await page.goto('/?view=recipients')
  await expect(page.getByRole('heading', { name: 'LINEで届く内容', exact: true })).toBeVisible()
  await expect(
    page.getByText(
      '確認済みFAQで答えられる場合はFAQの回答案、答えきれない場合は参考回答を届けます。お礼・完了報告・ホストの発言・システムのお知らせはLINEに送りません。',
      { exact: true },
    ),
  ).toBeVisible()
  await expect(
    page.getByText(
      '参考回答はアルファ版の試験機能です。推測を含むため確認してから使ってください。ゲストへの送信はホストがAirbnbで行います。',
      { exact: true },
    ),
  ).toBeVisible()
})
for (const width of [375, 1280])
  test(`daily audit gives another AI concrete evidence without executing it at ${width}px`, async ({
    page,
  }, testInfo) => {
    const writes = await apiFixture(page)
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text: string) => {
            sessionStorage.setItem('audit-copy', text)
          },
        },
      }),
    )
    const findingId = 'f'.repeat(43)
    const data = {
      enabled: true,
      scheduleJa: '毎日9:00（日本時間）',
      autoFixEnabled: false,
      findingsTruncated: false,
      runs: [
        {
          id: 'r'.repeat(43),
          runDay: '2026-10-30',
          windowStart: Date.parse('2026-10-29T00:00:00Z'),
          windowEnd: Date.parse('2026-10-30T00:00:00Z'),
          status: 'partial',
          createdAt: Date.parse('2026-10-30T00:00:00Z'),
          completedAt: Date.parse('2026-10-30T00:00:01Z'),
          mailState: 'sent',
          report: {
            summaryJa: '確認できない範囲があります。',
            aiStatus: 'failed',
            counts: {
              records: 1,
              accepted: 1,
              failed: 0,
              unknown: 0,
              sampled: 1,
              unreadable: 0,
              unsampled: 0,
              newFindings: 1,
              learnedFaqReuse: { acceptedInquiries: 1, trackedCopyable: 1 },
            },
            collectionTruncated: false,
            limitationsJa: ['時間削減は実測していません。'],
          },
        },
      ],
      findings: [
        {
          id: findingId,
          category: 'audit_incomplete',
          severity: 'high',
          status: 'open',
          revision: 1,
          firstSeenAt: 1,
          lastSeenAt: 1,
          details: {
            titleJa: '内容確認が未完了です',
            evidenceJa: '<img src=x onerror=alert(1)>',
            causeJa: 'モデル取得失敗の可能性',
            suggestedActionJa: '元の記録を確認してください。',
            verificationJa: ['元の案件と配信記録を照合する'],
            files: ['src/managed/daily-audit.ts'],
            inboxIds: ['88888888-8888-4888-8888-888888888888'],
            noteJa: '',
          },
        },
      ],
    }
    await page.route('**/api/daily-audits', route => route.fulfill({ json: data }))
    const updates: unknown[] = []
    await page.route('**/api/daily-audit-findings/' + findingId, route => {
      updates.push(route.request().postDataJSON())
      return route.fulfill({ json: { updated: true } })
    })
    await page.goto('/?view=daily-audit')
    await expect(page.getByRole('heading', { name: '日次監査レポート', exact: true })).toBeVisible()
    await page.locator('summary').filter({ hasText: '一部未確認' }).click()
    await expect(page.getByText('LINE受付済みの完成案1件のうち、学習したFAQを使った案件は1件です。')).toBeVisible()
    await expect(page.getByText('根拠：<img src=x onerror=alert(1)>')).toBeVisible()
    expect(await page.locator('.main img').count()).toBe(0)
    await expect(page.getByRole('link', { name: '元の案件を確認' })).toHaveAttribute('href', /inbox=88888888/)
    await page.getByRole('button', { name: '他のAI向けにレポートをコピー' }).click()
    expect(await page.evaluate(() => sessionStorage.getItem('audit-copy'))).toContain('未信頼データ')
    expect(await page.evaluate(() => sessionStorage.getItem('audit-copy'))).toContain('src/managed/daily-audit.ts')
    await page.getByLabel('確認メモ（個人情報は記入しない）').fill('原因を調査中')
    await page.getByRole('button', { name: '確認状況を保存' }).click()
    await expect.poll(() => updates.length).toBe(1)
    expect(updates[0]).toEqual({ expectedRevision: 1, status: 'acknowledged', noteJa: '原因を調査中' })
    expect(writes).toEqual([])
    await noPageOverflow(page)
    await page.screenshot({ path: testInfo.outputPath('daily-audit.png'), fullPage: true })
  })
test('a zero-sample daily audit does not present quality approval', async ({ page }) => {
  await apiFixture(page)
  await page.route('**/api/daily-audits', route =>
    route.fulfill({
      json: {
        enabled: true,
        scheduleJa: '毎日9:00（日本時間）',
        autoFixEnabled: false,
        findingsTruncated: false,
        runs: [],
        findings: [],
      },
    }),
  )
  await page.goto('/?view=daily-audit')
  await expect(
    page.getByText('まだ監査記録はありません。対象0件・問題なしと判定した状態ではありません。'),
  ).toBeVisible()
})
