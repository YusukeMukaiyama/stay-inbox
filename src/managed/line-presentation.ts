import { z } from 'zod'
import type { ReviewFocusDto, InquiryBriefDto, ReferenceProposalDto } from './ui-contracts'
import { PALETTE } from './design-tokens'
import type { LineLanguageView } from './line-language'
import { originalLanguage } from './draft-judgment'
import { hasBlank } from './reference-blank'
import { LANGUAGE_NAMES } from './faq-translations'
const Color = z.string().regex(/^#[a-fA-F0-9]{6}$/),
  Spacing = z.enum(['none', 'xs', 'sm', 'md', 'lg', 'xl', 'xxl']),
  Pixels = z.string().regex(/^\d{1,2}px$/)
const UriAction = z
  .object({
    type: z.literal('uri'),
    label: z.string().min(1).max(20),
    uri: z.url().refine(s => new URL(s).protocol === 'https:'),
  })
  .strict()
// Copies an already displayed, complete FAQ reply on the owner's own phone. LINE limits it to 1000 characters.
const ClipboardAction = z
  .object({
    type: z.literal('clipboard'),
    label: z.string().min(1).max(20),
    clipboardText: z.string().min(1).max(1000),
  })
  .strict()
// The only postback a card may carry: the signed LINE webhook marks this one inquiry handled.
export const HANDLED_POSTBACK = /^handled:v1:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/
const HandledPostback = z
  .object({
    type: z.literal('postback'),
    label: z.literal('対応済みにする'),
    data: z.string().regex(HANDLED_POSTBACK),
    displayText: z.literal('対応済みにする'),
  })
  .strict()
const Text = z
  .object({
    type: z.literal('text'),
    text: z.string().min(1).max(5000),
    wrap: z.boolean().optional(),
    size: z.enum(['xxs', 'xs', 'sm', 'md', 'lg', 'xl', 'xxl']).optional(),
    weight: z.enum(['regular', 'bold']).optional(),
    color: Color.optional(),
    margin: Spacing.optional(),
    align: z.enum(['start', 'center', 'end']).optional(),
    flex: z.number().int().nonnegative().optional(),
  })
  .strict()
const Separator = z
  .object({ type: z.literal('separator'), margin: Spacing.optional(), color: Color.optional() })
  .strict()
const Button = z
  .object({
    type: z.literal('button'),
    style: z.enum(['primary', 'secondary', 'link']),
    height: z.enum(['sm', 'md']).optional(),
    color: Color.optional(),
    action: z.discriminatedUnion('type', [UriAction, ClipboardAction, HandledPostback]),
  })
  .strict()
// Text-only layouts: answer panels and the status/property row in the header.
const Panel = z
  .object({
    type: z.literal('box'),
    layout: z.enum(['vertical', 'horizontal']),
    contents: z.array(Text).min(1).max(10),
    spacing: Spacing.optional(),
    margin: Spacing.optional(),
    paddingAll: Pixels.optional(),
    cornerRadius: Pixels.optional(),
    backgroundColor: Color.optional(),
  })
  .strict()
const Box = z
  .object({
    type: z.literal('box'),
    layout: z.literal('vertical'),
    contents: z
      .array(z.union([Text, Separator, Button, Panel]))
      .min(1)
      .max(20),
    spacing: Spacing.optional(),
    paddingAll: Pixels.optional(),
    backgroundColor: Color.optional(),
  })
  .strict()
export const FlexNotification = z
  .object({
    type: z.literal('flex'),
    altText: z.string().min(1).max(400),
    contents: z
      .object({ type: z.literal('bubble'), size: z.literal('mega'), header: Box, body: Box, footer: Box })
      .strict(),
  })
  .strict()
export const LineNotificationPayload = z
  .object({
    to: z.string().regex(/^U[a-f0-9]{32}$/),
    messages: z
      .array(
        z.union([z.object({ type: z.literal('text'), text: z.string().min(1).max(5000) }).strict(), FlexNotification]),
      )
      .length(1),
  })
  .strict()
// Shown when only one of several connected mailboxes received a notification whose speaker could not be
// confirmed: Airbnb sends a co-host's own reply to the other host only, so it may not be a guest's question.
export const PARTIAL_ARRIVAL_NOTE = '片方のメールにだけ届いたため、相方の返信かもしれません。'
export function withArrivalNote(card: z.infer<typeof FlexNotification>): z.infer<typeof FlexNotification> {
  return FlexNotification.parse({
    ...card,
    altText: [card.altText, '片方のメールにだけ届いた通知'].join('｜').slice(0, 400),
    contents: {
      ...card.contents,
      header: {
        ...card.contents.header,
        contents: [
          ...card.contents.header.contents,
          { type: 'text', text: PARTIAL_ARRIVAL_NOTE, wrap: true, size: 'xs', weight: 'bold', color: PALETTE.card },
        ],
      },
    },
  })
}
// Every text of a card in reading order, for the app's no-send preview.
export function cardTexts(box: z.infer<typeof Box>): string[] {
  return box.contents.flatMap(part =>
    part.type === 'text' ? [part.text] : part.type === 'box' ? part.contents.map(t => t.text) : [],
  )
}
const categories: Record<string, string> = {
  semantic_faq_missing: 'この質問に答える確認済みFAQがありません。回答・対応可否を判断してください。',
  semantic_faq_unclear: '該当するFAQを特定できませんでした。質問と物件情報を確認してください。',
  semantic_incident: '安全・入室などのトラブルの可能性があります。内容を確認してください。',
  semantic_catalog_limit: 'FAQの照合上限に達しました。問い合わせを確認してください。',
  semantic_coverage_limit: '返信案の判定が処理上限に達しました。問い合わせを確認してください。',
  semantic_reply_limit: '返信案が保存できる長さを超えました。質問とFAQを確認してください。',
  ai_message_call_limit: 'この問い合わせの判定が処理上限に達しました。',
  message_truncated: 'メールの本文を全て確認できませんでした。Airbnbの原文を確認してください。',
  semantic_source_limit: '参照するFAQが多いため、質問と回答を確認してください。',
  supported_review: 'FAQで答えられる部分だけの返信案です。',
  property_confirmation_required: 'どの物件の問い合わせかを確認してください。',
  facts_unconfirmed: '物件情報の確認が必要です。',
  template_values_missing: '回答に必要な物件情報が不足しています。',
  danger_tripwire: '予約の変更・困りごとなど、判断が必要な内容の可能性があります。',
  injection_tripwire: '不審な指示が含まれる可能性があります。',
  wifi_service_issue: 'Wi-Fiの接続不具合です。復旧に必要な状況を確認してください。',
  jev_unavailable: 'AIによる判定ができなかったため、確認をお願いします。',
  ai_quota_exhausted: '判定の利用上限に達したため、確認をお願いします。',
  mail_context_ambiguous: '問い合わせの範囲を確定できませんでした。メール全体を確認してください。',
  low_confidence: 'FAQの回答で質問に答えきれているか確認してください。',
  mixed_or_incomplete: 'FAQだけでは答えられない依頼を含む可能性があります。',
  semantic_risk_or_uncertainty: '判断が必要な内容を含む可能性があるため、返信案は作っていません。',
  routing_uncertain: '該当するFAQを確定できませんでした。',
  scope_uncertain: '依頼の範囲を確定できませんでした。',
  no_request_detected: '質問が見つかりません。返信が必要か確認してください。',
  conversation_daily_limit: '同じ会話の今日の新着が上限を超えたため、AIで判定していません。内容を確認してください。',
  faq_unmatched: '対応するFAQが見つかりませんでした。',
  live_mail_unavailable: 'メールを取り込めませんでした。元のGmailで確認してください。',
}
export function applicationOrigin(value: string): string {
  const u = new URL(value)
  if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash)
    throw Error('line_app_origin_invalid')
  return u.origin
}
export function appLink(origin: string, params: Record<string, string>): string {
  const u = new URL('/', applicationOrigin(origin))
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  u.searchParams.set('openExternalBrowser', '1')
  return u.toString()
}
// The Airbnb conversation read from Airbnb's own reply button (listing.ts). Opened outside
// LINE, so the phone's Airbnb app or signed-in browser handles it.
export const AIRBNB_THREAD_URL = /^https:\/\/www\.airbnb\.(?:com|jp)\/hosting\/thread\/\d{1,20}$/
export function airbnbLink(url: string): string {
  if (!AIRBNB_THREAD_URL.test(url)) throw Error('airbnb_thread_url_invalid')
  const u = new URL(url)
  u.searchParams.set('openExternalBrowser', '1')
  return u.toString()
}
const AIRBNB_CONVERSATION_ACTION = 'Airbnbで会話を開く'
const clip = (text: string, max: number) => Array.from(text).slice(0, max).join('')
const bullets = (items: string[], max: number, extra = 0) =>
  items
    .slice(0, max)
    .map(i => '・' + i)
    .join('\n') +
  (items.length > max || extra ? `\n・ほか${Math.max(0, items.length - max) + extra}件はアプリで確認` : '')
const COPY_LIMIT = 1000
// `focus` holds fixed labels only (review-focus.ts): the topic and the points a person decides.
export function notificationReplyVisible(input: {
  reason: string
  draftAllowed: boolean
  urgent: boolean
  draft: string
  provisional?: boolean
}) {
  const blocked = [
    'danger_tripwire',
    'injection_tripwire',
    'wifi_service_issue',
    'jev_unavailable',
    'ai_quota_exhausted',
    'mail_context_ambiguous',
    'mail_or_context_invalid',
    'facts_unconfirmed',
    'property_confirmation_required',
    'template_values_missing',
  ].includes(input.reason)
  const provisional =
    input.provisional === true &&
    ![
      'injection_tripwire',
      'jev_unavailable',
      'ai_quota_exhausted',
      'mail_context_ambiguous',
      'mail_or_context_invalid',
      'property_confirmation_required',
    ].includes(input.reason)
  return (
    input.draftAllowed &&
    (!blocked || provisional) &&
    !input.urgent &&
    !!input.draft.trim() &&
    input.draft.length <= 4000
  )
}
export function notificationCard(input: {
  language?: LineLanguageView | null
  englishForReview?: string
  reference?: ReferenceProposalDto | null
  questionsOnly?: boolean
  referencePending?: boolean
  propertyRevisionChanged?: boolean
  origin: string
  inboxId: string
  propertyName: string
  receivedAt: number
  reason: string
  urgent: boolean
  draft: string
  draftAllowed: boolean
  ready: boolean
  provisional?: boolean
  proposal?: boolean
  brief?: InquiryBriefDto | null
  focus?: ReviewFocusDto | null
  evidence?: { count: number; topics: string[]; reviewCount?: number } | null
  // Present only for a reply button Airbnb rendered in the authenticated notification.
  airbnbUrl?: string | null
  // Only while the signed LINE webhook can receive the answer (see line-link.ts).
  handledAction?: boolean
}) {
  applicationOrigin(input.origin)
  const provisional = input.provisional === true
  const reference = input.urgent ? null : input.reference
  const referencePending = !input.urgent && !reference && input.referencePending
  const hasDraft = notificationReplyVisible(input)
  const partial = hasDraft && !provisional && input.reason === 'supported_review'
  const ready = !reference && !referencePending && hasDraft && !provisional && !partial && input.ready
  const language = input.language
  const targetLanguage = language?.japanese ? 'ja' : language?.guestLanguage
  const draftJapanese = originalLanguage(input.draft) === 'ja'
  const draftLanguage = draftJapanese ? 'ja' : language?.draftLanguage
  const translation = language?.replyTranslation
  // A cached translation for a different language cannot authorize copying.
  const translatedReply =
    draftJapanese && targetLanguage && targetLanguage !== 'ja' && translation?.language === targetLanguage
      ? translation
      : null
  const englishForReview = hasDraft && !reference && input.englishForReview
  const confirmedReply =
    translatedReply?.text ?? (targetLanguage && draftLanguage === targetLanguage ? input.draft : '')
  const legacyReply =
    !input.questionsOnly &&
    !targetLanguage &&
    !englishForReview &&
    (!language || (!draftLanguage && originalLanguage(language.original) === 'en'))
      ? input.draft
      : ''
  const faqReply = confirmedReply || legacyReply
  const canCopy = (text: string) => !!text.trim() && text.length <= COPY_LIMIT && !hasBlank(text)
  const referenceChecks = reference?.assumptions.map(a => a.labelJa) ?? []
  // No proposal sentence means every sentence is a courtesy or a fact from the property's own rules or this
  // conversation's host turns, so the reference needs no filling in and can be copied as it is.
  const referenceCopy =
    reference &&
    !reference.languageNeedsReview &&
    (!targetLanguage || targetLanguage === reference.language) &&
    !reference.assumptions.length &&
    !hasBlank(reference.replyJa)
      ? reference.language === 'ja'
        ? reference.replyJa
        : reference.replyNative
      : ''
  const referenceReady = canCopy(referenceCopy)
  const referenceBlank = !!reference && (hasBlank(reference.replyJa) || hasBlank(reference.replyNative))
  const faqReady = ready && canCopy(faqReply)
  const replyLanguagePending = ready && !faqReply
  const referenceComplete = !!referenceCopy && !referenceBlank
  let heading = '確認が必要です'
  let openLabel = '問い合わせを確認'
  if (input.urgent) {
    heading = '至急確認してください'
    openLabel = 'すぐに内容を確認'
  } else if (reference) {
    heading = referenceComplete
      ? '物件情報に基づく返信案'
      : referenceChecks.length || referenceBlank
        ? '返信前に確認が必要です'
        : 'ゲスト向けの返信を確認'
    openLabel = referenceBlank
      ? '空欄を埋めて仕上げる'
      : referenceComplete
        ? '返信案の全文を開く'
        : '確認して返信を仕上げる'
  } else if (replyLanguagePending) {
    heading = 'ゲスト向けの返信を確認'
    openLabel = '返信の言語と文面を確認'
  } else if (ready) {
    heading = hasBlank(faqReply)
      ? '空欄の確認が必要です'
      : input.questionsOnly
        ? 'FAQに基づく返信案'
        : '返信案ができました'
    openLabel = '返信案の全文を開く'
  } else if (hasDraft) {
    heading = provisional ? '確認待ちの仮返信案です' : '要確認の返信案です'
    openLabel = partial ? '残りの質問を確認' : '返信案と確認事項を開く'
  } else if (input.propertyRevisionChanged || referencePending) heading = '判定保留'
  const delivered = input.brief && input.brief.delivery !== 'unsent' ? input.brief.deliveryLabel : null
  const color = input.urgent ? PALETTE.urgent : faqReady || referenceReady ? PALETTE.brand : PALETTE.review
  const t = (text: string, extra: Partial<z.infer<typeof Text>> = {}): z.infer<typeof Text> => ({
    type: 'text',
    text,
    wrap: true,
    size: 'sm',
    color: PALETTE.ink,
    ...extra,
  })
  const label = (text: string, ink: string = PALETTE.muted) => t(text, { size: 'xs', weight: 'bold', color: ink })
  const panel = (text: string, backgroundColor: string = PALETTE.kinari): z.infer<typeof Panel> => ({
    type: 'box',
    layout: 'vertical',
    paddingAll: '12px',
    cornerRadius: '8px',
    backgroundColor,
    contents: [t(text, { size: 'sm' })],
  })
  const property = clip(input.propertyName, 60) || '物件の確認待ち'
  const received =
    Number.isFinite(input.receivedAt) && input.receivedAt > 0
      ? new Intl.DateTimeFormat('ja-JP', {
          timeZone: 'Asia/Tokyo',
          month: 'numeric',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }).format(input.receivedAt) + ' 受信'
      : ''
  const normalized = (value: string) =>
    value
      .normalize('NFKC')
      .replace(/[\s。？！?!]+/g, '')
      .toLowerCase()
  const unique = (values: string[]) =>
    values.filter((v, i) => v.trim() && values.findIndex(x => normalized(x) === normalized(v)) === i)
  const topic = input.focus?.topic ? clip(input.focus.topic, 120) : ''
  const questions = unique(input.brief?.questions ?? [])
  const previewQuestion =
    [
      input.reason === 'wifi_service_issue' ? topic : '',
      reference?.summaryJa,
      ...questions,
      questions.length && topic.endsWith('（推定）') ? '' : topic,
    ].find(
      value =>
        value &&
        !/^(?:内容を特定できない質問|具体的な質問をアプリの原文で確認|新しい質問・依頼があるか確認)/.test(value),
    ) ?? (questions.length ? 'メッセージの詳細を確認' : '')
  const shownQuestions = questions.slice(0, 3)
  const focusChecks = input.focus?.checks ?? []
  const decisionChecks = input.brief?.decisions ?? []
  const checkSources = unique(input.urgent ? [...focusChecks, ...decisionChecks] : [...decisionChecks, ...focusChecks])
  const checks = checkSources.filter(c => !shownQuestions.some(q => normalized(q) === normalized(c)))
  const singleQuestionShown = (q: string) =>
    !language?.original && shownQuestions.length === 1 && normalized(shownQuestions[0]) === normalized(q)
  const pending = input.brief?.unansweredDetails?.length
    ? input.brief.unansweredDetails.map(x =>
        singleQuestionShown(x.question) ? x.reason : x.question + '：' + x.reason,
      )
    : (input.brief?.unanswered ?? []).map(q =>
        singleQuestionShown(q) ? 'この質問への回答・対応可否を確認' : q + '：回答・対応可否を確認',
      )
  const tasks = unique([...checks, ...pending])
  const contents: z.infer<typeof Box>['contents'] = []
  if (input.urgent)
    contents.push(
      t('Airbnbで元の会話を今すぐ開き、状況を確認してください。', { weight: 'bold', color: PALETTE.urgent }),
    )
  if (referenceChecks.length)
    contents.push(
      label(`返信前に確認すること（${referenceChecks.length}点）`, PALETTE.review),
      panel(referenceChecks.map((c, i) => `${i + 1}. ${c}`).join('\n'), PALETTE.reviewSoft),
    )
  else if (!reference && !ready && tasks.length)
    contents.push(
      label('確認すること', input.urgent ? PALETTE.urgent : PALETTE.review),
      panel(
        bullets(tasks, 3, input.brief?.remainingDecisionCount ?? 0),
        input.urgent ? PALETTE.urgentSoft : PALETTE.reviewSoft,
      ),
    )
  const factsStart = contents.length
  const knownFacts = unique(
    (reference?.knownFactsJa ?? []).filter(text => !text.startsWith('ゲストの申告（未検証）：') && !hasBlank(text)),
  )
  if (referenceChecks.length && knownFacts.length)
    contents.push(label('分かっていること'), panel(knownFacts.join('\n')))
  const sourceStart = contents.length
  let englishPanel: { start: number; length: number } | undefined
  if (language?.original) {
    const sourceText = (title: string, text: string) => {
      contents.push(
        label(title + (text.length > 1000 ? '（続きはアプリ）' : '')),
        t(text.length > 1000 ? clip(text, 1000) + '\n…全文はアプリで確認' : text),
      )
    }
    sourceText('ゲストの原文', language.original)
    if (!language.japanese) {
      if (language.guestJa) sourceText('日本語訳', language.guestJa)
      else {
        contents.push(
          t('日本語訳は準備できていません。原文を確認してください。', { size: 'xs', color: PALETTE.review }),
        )
        const hint = reference?.summaryJa || questions.join('・') || topic
        if (hint)
          contents.push(t('日本語の要点（全文訳ではありません）：' + hint, { size: 'xs', color: PALETTE.muted }))
      }
    }
  }
  const sourceNodeCount = contents.length - sourceStart
  if (reference) {
    contents.push(
      ...(!language?.original ? [label('質問の要点'), t(reference.summaryJa)] : []),
      referenceReady
        ? t('物件情報とこの会話の内容に基づく返信案です。', {
            size: 'xs',
            color: PALETTE.muted,
          })
        : t(
            referenceBlank
              ? '【 】は推測していない点です。確認した内容を入れてから返信してください。'
              : referenceChecks.length
                ? '未確認の内容を含む案です。確認事項に沿って参考文を仕上げてください。'
                : referenceComplete
                  ? '長い返信案は、下のボタンから全文を開けます。'
                  : '参考文をもとに、ゲストに送る言語と文面を確認してください。',
            { size: 'xs', color: PALETTE.review },
          ),
      label(
        referenceReady
          ? reference.language === 'ja'
            ? '返信案（物件情報に基づく）'
            : '返信案・日本語（物件情報に基づく）'
          : referenceBlank
            ? '参考返信文（空欄あり）'
            : reference.language === 'ja'
              ? '参考返信文（確認前）'
              : '参考返信文・日本語（確認前）',
        referenceReady ? PALETTE.brand : PALETTE.review,
      ),
      panel(reference.replyJa),
    )
    if (reference.languageNeedsReview || (targetLanguage && targetLanguage !== reference.language))
      contents.push(
        t('ゲストの言語をAirbnbの会話で確認してから返信してください。', { size: 'xs', color: PALETTE.review }),
      )
    if (reference.language !== 'ja' && reference.replyNative)
      contents.push(
        label(
          (referenceReady ? '返信案・' : '参考返信文・') + LANGUAGE_NAMES[reference.language],
          referenceReady ? PALETTE.brand : PALETTE.review,
        ),
        panel(reference.replyNative),
      )
  } else {
    if (!language?.original && questions.length)
      contents.push(
        label('ゲストの質問（日本語の要点）'),
        t(bullets(questions, 3, input.brief?.remainingQuestionCount ?? 0)),
      )
    else if (!language?.original && topic) contents.push(label('問い合わせの内容'), t(topic, { weight: 'bold' }))
    if (
      !input.urgent &&
      ['semantic_coverage_limit', 'semantic_reply_limit', 'ai_message_call_limit', 'message_truncated'].includes(
        input.reason,
      )
    )
      contents.push(t(categories[input.reason], { color: PALETTE.muted }))
    else if (input.propertyRevisionChanged && !input.urgent)
      contents.push(
        t('FAQや物件情報が更新されました。最新の情報を確認してから、Airbnbで返信してください。', {
          color: PALETTE.muted,
        }),
      )
    else if (referencePending && !hasDraft)
      contents.push(
        t('返信案は準備できていません。Airbnbで元の会話を開き、未回答の質問への対応を確認してください。', {
          color: PALETTE.muted,
        }),
      )
    else if (!input.urgent && !ready && !hasDraft)
      contents.push(t(categories[input.reason] ?? '内容を確認して対応を判断してください。', { color: PALETTE.muted }))
    if (hasDraft) {
      const title = provisional
        ? '確認待ちの仮返信案'
        : partial
          ? 'FAQで分かっていること'
          : replyLanguagePending
            ? '物件情報に基づく参考文'
            : ready
              ? '返信案'
              : '返信案（要確認）'
      const ink = faqReady ? PALETTE.brand : PALETTE.review
      const replyJa = draftJapanese ? input.draft : language?.replyJa || ''
      const guestReply = draftJapanese ? (translatedReply?.text ?? '') : input.draft
      const guestReplyLanguage = draftJapanese ? translatedReply?.language : draftLanguage
      if (!language || (language.japanese && draftJapanese)) contents.push(label(title, ink), panel(input.draft))
      else {
        if (replyJa) contents.push(label(title + '・日本語', ink), panel(replyJa))
        if (guestReply && guestReply !== replyJa)
          contents.push(
            label(guestReplyLanguage ? title + '・' + LANGUAGE_NAMES[guestReplyLanguage] : title, ink),
            panel(guestReply),
          )
        if (!replyJa) contents.push(t('返信案の日本語訳は準備できていません。', { size: 'xs', color: PALETTE.review }))
        if (translatedReply) contents.push(t('訳し戻しで内容を確認済みです。', { size: 'xs', color: PALETTE.muted }))
        if (!targetLanguage && englishForReview && englishForReview !== guestReply) {
          contents.push(
            t('ゲストの言語を確認してください。英語で返信する場合は、アプリで英語の返信案を使えます。', {
              size: 'xs',
              color: PALETTE.review,
            }),
          )
          if (englishForReview.length <= COPY_LIMIT) {
            englishPanel = { start: contents.length, length: 2 }
            contents.push(label('返信案・英語（言語の確認が必要）', PALETTE.review), panel(englishForReview))
          }
        }
      }
      if (replyLanguagePending)
        contents.push(
          t(
            targetLanguage
              ? LANGUAGE_NAMES[targetLanguage] + 'の返信は準備できていません。参考文をもとに返信を整えてください。'
              : 'Airbnbでゲストの言語を確認し、参考文をもとに返信を整えてください。',
            { size: 'xs', color: PALETTE.review },
          ),
        )
      if (partial && !tasks.length)
        contents.push(
          t('Airbnbの会話で、回答が残っている質問を確認してください。', { size: 'xs', color: PALETTE.review }),
        )
      if (provisional)
        contents.push(
          t('受付・確認待ちの案です。質問への回答は完了していません。', { size: 'xs', color: PALETTE.review }),
        )
      if (ready && input.evidence)
        contents.push(t('確認済みの物件情報に基づく返信案です。', { size: 'xs', color: PALETTE.muted }))
    }
    if (!tasks.length && !ready && !partial && input.evidence?.reviewCount)
      contents.push(t('回答できていない内容をアプリで確認してください。', { size: 'xs', color: PALETTE.review }))
  }
  if (!delivered)
    contents.push(
      { type: 'separator', margin: 'md', color: PALETTE.line },
      t('ゲストへのメールは送信していません。返信はAirbnbで行ってください。', { size: 'xxs', color: PALETTE.muted }),
    )
  const copyText = referenceReady ? referenceCopy : faqReady ? faqReply : ''
  const foreignReply = reference ? reference.language !== 'ja' : language && !language.japanese
  const action: z.infer<typeof Button>['action'] = copyText
    ? {
        type: 'clipboard',
        label: foreignReply ? 'ゲスト向け返信をコピー' : '返信案をコピー',
        clipboardText: copyText,
      }
    : { type: 'uri', label: openLabel, uri: appLink(input.origin, { inbox: input.inboxId }) }
  const airbnbAction: z.infer<typeof UriAction> | null =
    copyText && input.airbnbUrl && AIRBNB_THREAD_URL.test(input.airbnbUrl)
      ? { type: 'uri', label: AIRBNB_CONVERSATION_ACTION, uri: airbnbLink(input.airbnbUrl) }
      : null
  const card = FlexNotification.parse({
    type: 'flex',
    // The chat list and the push preview show only this line.
    altText: [
      heading,
      property,
      clip(previewQuestion, 100),
      clip(referenceChecks[0] ?? (!ready ? tasks[0] : '') ?? '', 90),
    ]
      .filter(Boolean)
      .join('｜')
      .slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '16px',
        backgroundColor: color,
        spacing: 'xs',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            spacing: 'md',
            backgroundColor: color,
            contents: [
              t(heading, { size: 'md', weight: 'bold', color: PALETTE.card, flex: 2 }),
              t(property, { size: 'xl', weight: 'bold', align: 'end', color: PALETTE.card, flex: 1 }),
            ],
          },
          ...(received ? [t(received, { size: 'xs', color: PALETTE.card })] : []),
          // A saved delivery state (preview of an older inquiry) replaces the unsent note.
          ...(delivered ? [t(delivered, { size: 'xs', weight: 'bold' as const, color: PALETTE.card })] : []),
        ],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '16px', spacing: 'md', contents },
      footer: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '12px',
        spacing: 'sm',
        contents: [{ type: 'button', style: 'primary', height: 'sm', color, action }],
      },
    },
  })
  const bytes = () => new TextEncoder().encode(JSON.stringify(card.contents)).length
  if (bytes() > 30000 && englishPanel) card.contents.body.contents.splice(englishPanel.start, englishPanel.length)
  if (bytes() > 30000 && sourceNodeCount)
    card.contents.body.contents.splice(
      sourceStart,
      sourceNodeCount,
      t('原文と日本語訳が長いため、全文はアプリで確認してください。', { size: 'xs', color: PALETTE.muted }),
    )
  // The complete reply and required checks take priority over the supporting summary.
  if (bytes() > 30000 && sourceStart > factsStart)
    card.contents.body.contents.splice(factsStart, sourceStart - factsStart)
  if (bytes() > 30000) throw Error('line_bubble_too_large')
  if (airbnbAction) {
    card.contents.footer.contents.push({
      type: 'button',
      style: 'link',
      height: 'sm',
      action: airbnbAction,
    })
    if (bytes() > 30000) card.contents.footer.contents.pop()
  }
  return card
}
// A compact four-area menu: the open inquiries take the widest area; the rest are lookups.
export const MENU_TILES = [
  { label: '未対応の問い合わせ', description: '返信案・要確認', view: 'inbox', icon: 'inbox', primary: true },
  { label: '物件とFAQ', description: '返信案の根拠', view: 'properties', icon: 'house', primary: false },
  { label: '受付状況', description: '期限・通知', view: 'status', icon: 'status', primary: false },
  { label: '使い方', description: 'はじめに', view: 'help', icon: 'help', primary: false },
] as const
// Tap areas split at the middle of each gap, so a tap between two drawn tiles still counts.
export const MENU_EDGES = [0, 990, 1488, 1986, 2500] as const
export function richMenu(origin: string) {
  applicationOrigin(origin)
  return {
    size: { width: 2500, height: 843 },
    selected: true,
    name: 'Stay Inbox メニュー v3',
    chatBarText: 'メニュー',
    areas: MENU_TILES.map((tile, i) => ({
      bounds: { x: MENU_EDGES[i], y: 0, width: MENU_EDGES[i + 1] - MENU_EDGES[i], height: 843 },
      action: { type: 'uri' as const, label: tile.label, uri: appLink(origin, { view: tile.view }) },
    })),
  }
}

type Card = z.infer<typeof FlexNotification>
const isAirbnbAction = (part: Card['contents']['footer']['contents'][number]) =>
  part.type === 'button' && part.action.type === 'uri' && part.action.label === AIRBNB_CONVERSATION_ACTION

// A queued card may predate the optional conversation button. An existing
// button still has to match the current verified link, including on retries.
const sameAirbnbAction = (stored: Card, current: Card) => {
  const previous = stored.contents.footer.contents.filter(isAirbnbAction)
  return (
    !previous.length ||
    JSON.stringify(previous) === JSON.stringify(current.contents.footer.contents.filter(isAirbnbAction))
  )
}

// A queued payload must still contain the same visible answer panel and clipboard text.
export function sameNotificationReply(
  stored: z.infer<typeof FlexNotification>,
  current: z.infer<typeof FlexNotification>,
): boolean {
  const panels = (card: z.infer<typeof FlexNotification>) =>
    card.contents.body.contents.filter(p => p.type === 'box').map(p => JSON.stringify(p.contents.map(t => t.text)))
  const clipboard = (card: z.infer<typeof FlexNotification>) =>
    card.contents.footer.contents.flatMap(part =>
      part.type === 'button' && part.action.type === 'clipboard' ? [part.action.clipboardText] : [],
    )
  const expected = panels(current)
  return (
    expected.length > 0 &&
    expected.every(p => panels(stored).includes(p)) &&
    JSON.stringify(clipboard(stored)) === JSON.stringify(clipboard(current)) &&
    sameAirbnbAction(stored, current)
  )
}

// Alpha references and checks may live outside a FAQ panel. Revalidate the full
// visible body and its answer-kind heading before sending an immutable payload.
export function sameInquiryContent(
  stored: z.infer<typeof FlexNotification>,
  current: z.infer<typeof FlexNotification>,
) {
  return (
    JSON.stringify(stored.contents.body) === JSON.stringify(current.contents.body) &&
    JSON.stringify(stored.contents.header.contents[0]) === JSON.stringify(current.contents.header.contents[0]) &&
    sameAirbnbAction(stored, current) &&
    JSON.stringify(stored.contents.footer.contents.filter(part => !isAirbnbAction(part))) ===
      JSON.stringify(current.contents.footer.contents.filter(part => !isAirbnbAction(part)))
  )
}
