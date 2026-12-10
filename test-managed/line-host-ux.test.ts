import { expect, it } from 'vitest'
import {
  notificationCard,
  cardTexts,
  sameNotificationReply,
  sameInquiryContent,
} from '../src/managed/line-presentation'
import type { ReferenceProposalDto, InquiryBriefDto } from '../src/managed/ui-contracts'
const base = {
  origin: 'https://example.test',
  inboxId: '66666666-6666-4666-8666-666666666666',
  propertyName: 'Synthetic',
  receivedAt: 1793600000000,
  reason: 'draft_only',
  urgent: false,
  draft: 'Approved answer.',
  draftAllowed: true,
  ready: true,
  airbnbUrl: 'https://www.airbnb.com/hosting/thread/123',
}
const proposal: ReferenceProposalDto = {
  version: 'reference-prediction-v1',
  kind: 'prediction',
  language: 'en',
  summaryJa: '早い時間に入室できるか知りたい。',
  checksJa: ['早い入室の可否：準備完了を確認した場合に限り、早い入室をご案内します。'],
  knownFactsJa: [],
  assumptions: [
    {
      id: 'a1',
      labelJa: '早い入室の可否',
      kind: 'permission',
      suggestedJa: '準備完了を確認した場合に限り、早い入室をご案内します。',
      reasonJa: '当日の状態は未確定。',
      basis: 'general_guess',
      sourceIds: [],
      scope: 'this_case',
    },
  ],
  conditionJa: '推測を含みます。',
  replyJa: '準備完了を確認した場合に限り、早い入室をご案内します。',
  replyPartsJa: [],
  replyNative: 'Early entry requires confirmation.',
}
const body = (card: ReturnType<typeof notificationCard>) => cardTexts(card.contents.body).join('\n')
it('shows one Japanese proposal and its guest-language translation, with checks before app completion', () => {
  const card = notificationCard({ ...base, ready: false, draftAllowed: false, reference: proposal })
  const text = body(card)
  expect(text.split(proposal.replyJa)).toHaveLength(2)
  expect(text.split(proposal.replyNative)).toHaveLength(2)
  expect(text).not.toContain('アルファ')
  expect(text).toContain('早い入室の可否')
  expect(text).toContain('未確認')
  expect(JSON.stringify(card)).not.toContain('clipboard')
  expect(JSON.stringify(card)).not.toContain('Airbnbで返信する')
  expect(JSON.stringify(card)).not.toContain('Airbnbの会話を見る')
})
it('does not cut off a safety condition at the end of a full FAQ or reference reply', () => {
  const reply = '説明です。'.repeat(110) + '清掃中は荷物を置いた後に退出し、施錠して鍵を戻してください。'
  expect(body(notificationCard({ ...base, draft: reply }))).toContain(reply)
  expect(body(notificationCard({ ...base, reference: { ...proposal, replyJa: reply } }))).toContain(reply)
})
it('does not hide reference decisions after three checks or silently clip their conditions', () => {
  const assumptions = Array.from({ length: 5 }, (_, i) => ({
    ...proposal.assumptions[0],
    id: 'a' + (i + 1),
    labelJa: '項目' + i + '：' + '条件'.repeat(50) + 'を確認',
  }))
  const text = body(
    notificationCard({ ...base, reference: { ...proposal, assumptions, checksJa: assumptions.map(a => a.labelJa) } }),
  )
  for (const a of assumptions) expect(text).toContain(a.labelJa)
})
it('merges duplicate pending questions and decisions into one actionable section', () => {
  const brief: InquiryBriefDto = {
    questions: ['荷物はどこに置きますか'],
    decisions: ['荷物はどこに置きますか'],
    answerable: [],
    unanswered: ['荷物はどこに置きますか'],
    unansweredDetails: [{ question: '荷物はどこに置きますか', kind: 'host_action', reason: 'ホストの判断が必要' }],
    remainingQuestionCount: 0,
    remainingDecisionCount: 0,
    partCount: 1,
    sourceCount: 0,
    delivery: 'unsent',
    deliveryLabel: '',
  }
  const text = body(
    notificationCard({
      ...base,
      ready: false,
      draftAllowed: false,
      brief,
      referencePending: true,
      focus: { topic: null, checks: ['荷物はどこに置きますか'] },
    }),
  )
  expect(text.match(/荷物はどこに置きますか/g)).toHaveLength(1)
  expect(text).not.toContain('まだ回答していない質問')
  expect(text).not.toContain('未回答の理由')
})
it('urgent input cannot expose a speculative reference or offer premature copy', () => {
  const card = notificationCard({ ...base, urgent: true, reference: proposal })
  expect(JSON.stringify(card)).not.toContain(proposal.replyJa)
  expect(JSON.stringify(card)).not.toContain('clipboard')
  expect(card.altText).toContain('至急')
})

it('copies exactly the text displayed, and sends surrogate-pair replies beyond the safe limit to the app', () => {
  const draft = '荷物は玄関に置いてください。'.repeat(30)
  const card = notificationCard({ ...base, draft })
  expect(body(card)).toContain(draft)
  const copy = card.contents.footer.contents.find(x => x.type === 'button' && x.action.type === 'clipboard')
  expect(copy && copy.type === 'button' && copy.action.type === 'clipboard' && copy.action.clipboardText).toBe(draft)
  const long = notificationCard({ ...base, draft: '😀'.repeat(501) })
  expect(body(long)).toContain('😀'.repeat(501))
  expect(JSON.stringify(long)).not.toContain('clipboard')
})

it('keeps an unanswered reason bound to its question when several questions are displayed', () => {
  const brief: InquiryBriefDto = {
    questions: ['Wi-Fiの接続情報を知りたい', '早く入室したい'],
    decisions: [],
    answerable: [],
    unanswered: ['早く入室したい'],
    unansweredDetails: [{ question: '早く入室したい', kind: 'host_action', reason: '当日の可否を判断' }],
    remainingQuestionCount: 0,
    remainingDecisionCount: 0,
    partCount: 2,
    sourceCount: 1,
    delivery: 'unsent',
    deliveryLabel: '',
  }
  const card = notificationCard({ ...base, ready: false, brief })
  expect(body(card)).toContain('早く入室したい：当日の可否を判断')
  expect(JSON.stringify(card)).not.toContain('clipboard')
})

it('uses a known question in the push preview when an earlier question could not be summarized', () => {
  const unknown = '内容を特定できない質問をアプリで確認（2か所）'
  const known = '退室前に必要な清掃・ゴミ・鍵などの作業を確認したい'
  const brief: InquiryBriefDto = {
    questions: [unknown, known],
    decisions: [],
    answerable: [],
    unanswered: [],
    remainingQuestionCount: 0,
    remainingDecisionCount: 0,
    partCount: 3,
    sourceCount: 0,
    delivery: 'unsent',
    deliveryLabel: '',
  }
  const card = notificationCard({ ...base, brief })
  expect(card.altText).toContain(known)
  expect(card.altText).not.toContain(unknown)
  expect(body(card)).toContain(unknown)
  expect(notificationCard({ ...base, brief: { ...brief, questions: [unknown] } }).altText).toContain(
    'メッセージの詳細を確認',
  )
})

it('keeps all ten long checks and the maximum reference reply within the Flex payload limit', () => {
  const assumptions = Array.from({ length: 10 }, (_, i) => ({
    ...proposal.assumptions[0],
    id: 'a' + (i + 1),
    labelJa: String(i) + '条件'.repeat(140),
  }))
  const card = notificationCard({ ...base, reference: { ...proposal, assumptions, replyJa: '説明。'.repeat(800) } })
  expect(body(card)).toContain('説明。'.repeat(800))
  for (const assumption of assumptions) expect(body(card)).toContain(assumption.labelJa)
  expect(new TextEncoder().encode(JSON.stringify(card.contents)).length).toBeLessThan(30000)
  expect(card.contents.header.backgroundColor).toBe('#9A5A12')
})

it('rejects an old truncated payload rather than reusing its retry key for a full answer', () => {
  const draft = '回答文です。'.repeat(100) + '清掃後に施錠してください。'
  const current = notificationCard({ ...base, draft })
  const old = structuredClone(current)
  const panel = old.contents.body.contents.find(p => p.type === 'box')!
  if (panel.type !== 'box') throw Error('reply_panel_missing')
  panel.contents[0].text = draft.slice(0, 480)
  expect(sameNotificationReply(old, current)).toBe(false)
  expect(sameInquiryContent(old, current)).toBe(false)
  const changedKind = structuredClone(current)
  const header = changedKind.contents.header.contents[0]
  if (header.type !== 'box') throw Error('header_row_missing')
  header.contents[0].text = '確認が必要です。'
  expect(sameInquiryContent(changedKind, current)).toBe(false)
})

it('keeps full bilingual reference answers and every check within the byte limit by moving a long source to the app', () => {
  const assumptions = Array.from({ length: 10 }, (_, i) => ({
    ...proposal.assumptions[0],
    id: 'a' + (i + 1),
    labelJa: '確認'.repeat(145),
  }))
  const replyJa = '説明。'.repeat(800),
    replyNative = '内容'.repeat(1500)
  const card = notificationCard({
    ...base,
    reference: { ...proposal, assumptions, replyJa, replyNative },
    language: { original: '原文'.repeat(800), guestJa: '翻訳'.repeat(800), replyJa: '', japanese: false },
  })
  const text = body(card)
  expect(text).toContain(replyJa)
  expect(text).toContain(replyNative)
  expect(text).toContain('全文はアプリで確認')
  expect(new TextEncoder().encode(JSON.stringify(card.contents)).length).toBeLessThan(30000)
})
