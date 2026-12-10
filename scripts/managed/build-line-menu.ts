// Deterministic vector artwork: no guest data, generated text or image API.
// Text is drawn as outlines from Noto Sans JP (SIL OFL), so the images are identical on every
// machine and never depend on installed fonts. Colors come from the shared design tokens.
import { writeFile, mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { URL } from 'node:url'
import { openSync, type Font } from 'fontkit'
import sharp from 'sharp'
import { NIGHT, PALETTE } from '../../src/managed/design-tokens'
import { MENU_TILES, richMenu, notificationCard, type FlexNotification } from '../../src/managed/line-presentation'
import { reviewFocusText, type FocusCheck } from '../../src/managed/review-focus'
import type { ReferenceProposalDto, UiCategory } from '../../src/managed/ui-contracts'
import type { z } from 'zod'
const root = new URL('../../assets/line/', import.meta.url)
const face = (weight: '500Medium' | '700Bold'): Font => {
  const font = openSync(
    createRequire(import.meta.url).resolve(`@expo-google-fonts/noto-sans-jp/${weight}/NotoSansJP_${weight}.ttf`),
  )
  if (!('layout' in font)) throw Error('font_collection_unexpected')
  return font
}
const bold = face('700Bold'),
  medium = face('500Medium')
// One line of outlined text on a baseline: proportional kana (palt), shrunk only to fit maxWidth.
function text(
  value: string,
  o: { font: Font; size: number; x: number; y: number; fill: string; anchor?: 'middle'; maxWidth?: number },
) {
  const run = o.font.layout(value, ['palt'])
  const ems = run.positions.reduce((n, p) => n + p.xAdvance, 0) / o.font.unitsPerEm
  const size = Math.min(o.size, (o.maxWidth ?? Infinity) / ems),
    k = size / o.font.unitsPerEm
  let pen = o.anchor === 'middle' ? o.x - (ems * size) / 2 : o.x,
    d = ''
  run.glyphs.forEach((glyph, i) => {
    const p = run.positions[i]
    d += glyph.path
      .scale(k, -k)
      .translate(pen + p.xOffset * k, o.y - p.yOffset * k)
      .toSVG()
    pen += p.xAdvance * k
  })
  // A tenth of a pixel is far below what a phone shows and keeps the SVG small.
  return `<path fill="${o.fill}" d="${d.replace(/-?\d+\.\d+/g, n => (+n).toFixed(1))}"/>`
}
// 48-unit line icons with round strokes: ink draws, accent fills or dims, ground cuts out.
const icons: Record<(typeof MENU_TILES)[number]['icon'], (ink: string, accent: string, ground: string) => string> = {
  // The guest's question and the reply already prepared.
  inbox: (ink, accent, ground) =>
    `<path d="M12 6h16a7 7 0 0 1 7 7v6a7 7 0 0 1-7 7H17l-7 6v-6.4A7 7 0 0 1 5 19v-6a7 7 0 0 1 7-7Z" stroke="${ink}"/>` +
    `<path d="M24 17h13a7 7 0 0 1 7 7v7a7 7 0 0 1-4 6.3V43l-6.5-5H24a7 7 0 0 1-7-7v-7a7 7 0 0 1 7-7Z" fill="${accent}" stroke="${accent}"/>` +
    `<path d="M24.5 25h12M24.5 31h8" stroke="${ground}"/>`,
  house: ink => `<path d="M6 21 24 7l18 14M11 18v22h26V18M18 28h12M18 34h8" stroke="${ink}"/>`,
  status: (ink, accent) =>
    `<circle cx="24" cy="24" r="17" stroke="${accent}"/><path d="M24 7a17 17 0 1 1-17 17M24 24v-9" stroke="${ink}"/>` +
    `<circle cx="24" cy="24" r="2.6" fill="${ink}"/>`,
  help: ink =>
    `<path d="M24 13c-5-3.5-11.5-4-18-2.5v26c6.5-1.5 13-1 18 2.5 5-3.5 11.5-4 18-2.5v-26C35.5 9 29 9.5 24 13ZM24 13v26" stroke="${ink}"/>`,
}
const icon = (
  name: keyof typeof icons,
  at: { x: number; y: number; size: number; stroke: number },
  ink: string,
  accent: string,
  ground: string,
) =>
  `<g transform="translate(${at.x} ${at.y}) scale(${at.size / 48})" fill="none" stroke-width="${at.stroke}" stroke-linecap="round" stroke-linejoin="round">${icons[name](ink, accent, ground)}</g>`
const ground = `<defs><linearGradient id="ground" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${NIGHT.groundTop}"/><stop offset="1" stop-color="${NIGHT.groundBottom}"/></linearGradient></defs>`
const menu = richMenu('https://app.example.test')
const { width: W, height: H } = menu.size,
  pad = 28,
  gap = 24,
  // Every label shares one baseline and every description another, across all four tiles.
  baseline = 600,
  subline = 694
const tiles = menu.areas.map((area, i) => {
  // Drawn tiles sit inside their tap areas with an even gap; the areas themselves touch.
  const left = i === 0 ? pad : area.bounds.x + gap / 2,
    right = i === menu.areas.length - 1 ? W - pad : area.bounds.x + area.bounds.width - gap / 2
  return { x: left, w: right - left }
})
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
${ground}
<rect width="${W}" height="${H}" fill="url(#ground)"/>
${MENU_TILES.map((tile, i) => {
  const { x, w } = tiles[i],
    cx = x + w / 2,
    tileRect = (fill: string) =>
      `<rect x="${x}" y="${pad}" width="${w}" height="${H - 2 * pad}" rx="44" fill="${fill}"/>`
  // The main tile is the one light surface on the night ground, with an arrow to open the list.
  if (tile.primary) {
    const ax = x + w - 120,
      ay = 140
    return [
      tileRect(PALETTE.kinari),
      icon(tile.icon, { x: x + 56, y: 64, size: 220, stroke: 2.4 }, PALETTE.brand, PALETTE.brass, PALETTE.kinari),
      `<circle cx="${ax}" cy="${ay}" r="56" fill="${PALETTE.brand}"/>`,
      `<path d="M${ax - 19} ${ay}h38M${ax + 3} ${ay - 20}l20 20-20 20" fill="none" stroke="${PALETTE.kinari}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>`,
      text(tile.label, { font: bold, size: 94, x: x + 64, y: baseline, fill: PALETTE.brand, maxWidth: w - 128 }),
      text(tile.description, { font: medium, size: 60, x: x + 66, y: subline, fill: PALETTE.muted }),
    ].join('\n')
  }
  return [
    tileRect(NIGHT.tile),
    icon(tile.icon, { x: cx - 84, y: 196, size: 168, stroke: 2.5 }, NIGHT.brass, NIGHT.track, NIGHT.tile),
    text(tile.label, {
      font: bold,
      size: 82,
      x: cx,
      y: baseline,
      anchor: 'middle',
      fill: NIGHT.text,
      maxWidth: w - 72,
    }),
    text(tile.description, {
      font: medium,
      size: 60,
      x: cx,
      y: subline,
      anchor: 'middle',
      fill: NIGHT.mist,
      maxWidth: w - 72,
    }),
  ].join('\n')
}).join('\n')}
</svg>`
await mkdir(root, { recursive: true })
await writeFile(new URL('stay-inbox-rich-menu.svg', root), svg)
const png = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer()
// LINE accepts a rich menu image of at most 1 MB.
if (png.length > 1000000) throw Error('line_menu_image_too_large')
await writeFile(new URL('stay-inbox-rich-menu.png', root), png)
// The profile mark: a house that is also a speech bubble, holding a prepared reply.
// LINE crops the image to a circle, so the mark stays well inside the middle.
const profile = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
${ground}
<rect width="1024" height="1024" fill="url(#ground)"/>
<g transform="translate(232 238) scale(${560 / 48})" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
<path d="M24 6.5 42 20.5V33a4 4 0 0 1-4 4H20l-8 6.5V37h-2a4 4 0 0 1-4-4V20.5Z" fill="${NIGHT.brass}" stroke="${NIGHT.brass}"/>
<path d="M16.5 25.5h15M16.5 31h9" fill="none" stroke="${NIGHT.ground}"/>
</g>
</svg>`
await writeFile(new URL('stay-inbox-profile.svg', root), profile)
await writeFile(
  new URL('stay-inbox-profile.png', root),
  await sharp(Buffer.from(profile)).png({ compressionLevel: 9 }).toBuffer(),
)
// Public, synthetic examples for inspecting copy/layout without sending to LINE.
const base = {
  origin: 'https://app.example.test',
  inboxId: '66666666-6666-4666-8666-666666666666',
  propertyName: '竹',
  receivedAt: 1791993964000,
  reason: 'draft_only',
  urgent: false,
  draft: 'Check-in is from 4:00 PM. The door code will be sent on the day of your arrival.',
  draftAllowed: true,
  ready: true,
  airbnbUrl: 'https://www.airbnb.jp/hosting/thread/1234567890',
  language: {
    original: 'What time can we check in?',
    guestJa: 'チェックインは何時からですか？',
    replyJa: 'チェックインは午後4時からです。入室コードは到着日にお知らせします。',
    japanese: false,
  },
}
const brief = (questions: string[], extra: { unanswered?: string[]; decisions?: string[] } = {}) => ({
  questions,
  decisions: extra.decisions ?? [],
  answerable: [],
  unanswered: extra.unanswered ?? [],
  remainingQuestionCount: 0,
  remainingDecisionCount: 0,
  partCount: questions.length,
  sourceCount: 1,
  delivery: 'unsent' as const,
  deliveryLabel: 'ゲストへのメールは送信していません',
})
// Focus labels come from the same fixed tables the Worker uses.
const focus = (topic: UiCategory, ...checks: FocusCheck[]) => reviewFocusText({ topic, topicCertain: true, checks })
const reference: ReferenceProposalDto = {
  version: 'reference-prediction-v1',
  kind: 'prediction',
  language: 'en',
  summaryJa: '午前中に荷物を置き、そのまま部屋に滞在できるか知りたい。',
  knownFactsJa: [],
  conditionJa: '確認してから使う案です。',
  assumptions: [
    {
      id: 'a1',
      labelJa: '荷物を置ける時刻',
      kind: 'permission',
      suggestedJa: '11時30分から荷物を置けます。',
      reasonJa: '当日の受入れ可否を確認する。',
      basis: 'general_guess',
      sourceIds: [],
      scope: 'this_case',
    },
    {
      id: 'a2',
      labelJa: '清掃中の滞在・退出と鍵の返却',
      kind: 'permission',
      suggestedJa: '清掃中は滞在できません。荷物を置いた後は退出し、施錠して鍵を戻してください。',
      reasonJa: '当日の対応条件を確認する。',
      basis: 'general_guess',
      sourceIds: [],
      scope: 'this_case',
    },
  ],
  checksJa: ['荷物を置ける時刻', '清掃中の滞在・退出と鍵の返却'],
  replyJa: '11時30分から荷物を置けます。清掃中は滞在できません。荷物を置いた後は退出し、施錠して鍵を戻してください。',
  replyNative:
    'You may leave your luggage from 11:30. You cannot stay during cleaning. After leaving your luggage, please go out, lock the door and return the key.',
  replyPartsJa: [],
}
const examples = [
  notificationCard({
    ...base,
    questionsOnly: true,
    brief: brief(['チェックインは何時からか知りたい']),
    focus: focus('checkin'),
    evidence: { count: 1, topics: ['チェックイン'] },
    handledAction: true,
  }),
  notificationCard({
    ...base,
    reference,
    propertyName: '梅',
    language: {
      original: 'Can we leave our luggage in the morning and stay in the room?',
      guestJa: '午前中に荷物を置き、そのまま部屋に滞在できますか？',
      replyJa: '',
      japanese: false,
    },
    draft: '',
    draftAllowed: false,
    ready: false,
  }),
  notificationCard({
    ...base,
    reason: 'semantic_faq_missing',
    referencePending: true,
    language: {
      original: 'Can you receive a luggage delivery for us?',
      guestJa: '荷物の配送を受け取ってもらえますか？',
      replyJa: '',
      japanese: false,
    },
    draft: '',
    draftAllowed: false,
    ready: false,
    brief: brief(['荷物の配送を受け取ってもらえるか知りたい']),
  }),
  notificationCard({
    ...base,
    reason: 'supported_review',
    ready: false,
    draft: 'Wi-Fi: Sample-Guest / Password: sample-demo',
    language: {
      original: 'What is the Wi-Fi password? Can you arrange an airport pickup?',
      guestJa: 'Wi-Fiのパスワードは何ですか？空港への迎えを手配できますか？',
      replyJa: 'Wi-Fi名：Sample-Guest / パスワード：sample-demo',
      japanese: false,
    },
    brief: brief(['Wi-Fiのパスワードを知りたい', '空港までの送迎を頼めるか知りたい'], {
      unanswered: ['空港までの送迎を頼めるか知りたい'],
    }),
    evidence: { count: 1, topics: ['Wi-Fi'], reviewCount: 1 },
    handledAction: true,
  }),
  notificationCard({
    ...base,
    reason: 'semantic_faq_missing',
    ready: false,
    draftAllowed: false,
    language: {
      original: 'Where are the spare rubbish bags?',
      guestJa: '予備のゴミ袋はどこにありますか？',
      replyJa: '',
      japanese: false,
    },
    brief: brief(['予備のゴミ袋がどこにあるか知りたい']),
    handledAction: true,
  }),
  notificationCard({
    ...base,
    reason: 'danger_tripwire',
    urgent: true,
    draftAllowed: false,
    focus: focus('checkin'),
    language: { original: '鍵が開かず入室できません。', guestJa: '', replyJa: '', japanese: true },
  }),
  notificationCard({
    ...base,
    questionsOnly: true,
    draft: 'チェックインは午後4時からです。入室コードは到着日にお知らせします。',
    language: {
      original: 'チェックインは何時からですか？',
      guestJa: '',
      replyJa: 'チェックインは午後4時からです。入室コードは到着日にお知らせします。',
      japanese: true,
    },
    evidence: { count: 1, topics: ['チェックイン'] },
  }),
]
await writeFile(new URL('notification-examples.json', root), JSON.stringify(examples, null, 2) + '\n')
type Box = z.infer<typeof FlexNotification>['contents']['body']
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
const px = { xxs: 11, xs: 12, sm: 14, md: 16, lg: 18, xl: 22, xxl: 24 } as const
const space = { none: 0, xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 40 }
// Local approximation of the generated Flex JSON, not a LINE client screenshot.
const renderBox = (box: Box): string =>
  `<div class="box" style="gap:${space[box.spacing ?? 'none']}px;background:${box.backgroundColor ?? PALETTE.card};padding:${box.paddingAll ?? '0px'}">${box.contents
    .map(c => {
      if (c.type === 'separator') return '<hr>'
      if (c.type === 'button')
        return `<div class="button ${c.style}" style="--button:${c.color ?? PALETTE.brand}">${escape(c.action.label)}</div>`
      const text = (p: Extract<Box['contents'][number], { type: 'text' }>) =>
        `<p style="font-size:${px[p.size ?? 'md']}px;color:${p.color ?? PALETTE.ink};font-weight:${p.weight === 'bold' ? 700 : 400};text-align:${p.align ?? 'start'};flex:${p.flex ?? 'initial'};min-width:0">${escape(p.text)}</p>`
      if (c.type === 'box')
        return `<div class="panel" style="display:flex;flex-direction:${c.layout === 'horizontal' ? 'row' : 'column'};gap:${space[c.spacing ?? 'none']}px;background:${c.backgroundColor ?? 'transparent'};padding:${c.paddingAll ?? '0px'};border-radius:${c.cornerRadius ?? '0px'}">${c.contents.map(text).join('')}</div>`
      return text(c)
    })
    .join('')}</div>`
const preview = examples
  .map(
    card =>
      `<article>${renderBox(card.contents.header)}${renderBox(card.contents.body)}${renderBox(card.contents.footer)}</article>`,
  )
  .join('')
await writeFile(
  new URL('notification-preview.html', root),
  `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>LINE通知カードの表示イメージ</title><style>body{margin:0;padding:24px;background:${PALETTE.paper};color:${PALETTE.ink};font-family:"Hiragino Sans","Noto Sans JP",system-ui,sans-serif}*{box-sizing:border-box}h1{font-size:22px;margin:0 0 6px}.note{font-size:13px;color:${PALETTE.muted};margin:0;line-height:1.6}main{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap;margin-top:20px}article{width:300px;flex:none;overflow:hidden;border-radius:16px;background:white;box-shadow:0 3px 12px ${PALETTE.ink}18}.box{display:flex;flex-direction:column}.box p{margin:0;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}.panel p{margin:0}hr{width:100%;border:0;border-top:1px solid ${PALETTE.line};margin:0}.button{display:flex;align-items:center;justify-content:center;min-height:40px;text-align:center;border-radius:6px;padding:8px;font-size:14px;font-weight:700;line-height:1.5;overflow-wrap:anywhere}.primary{background:var(--button);color:white}.secondary{background:var(--button);color:${PALETTE.ink}}.link{color:var(--button)}@media(max-width:347px){body{padding:10px}article{width:100%}main{gap:16px}}</style><h1>ホストに届くLINE</h1><p class="note">合成データ・実際のカードJSONからのローカル再現。LINEアプリでの実表示とは異なります。<br>ボタンの外部送信・操作は無効です。</p><main>${preview}</main></html>`,
)
console.log(JSON.stringify({ width: W, height: H, pngBytes: png.length, cards: examples.length }))
