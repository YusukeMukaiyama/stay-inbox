import { db } from './db'
import { liveReviewStatus } from './live-status'
import { intakeLineStatus, tenantIntakeState } from './mailbox-intake-state'
import type { ManagedEnv } from './types'
import type { ReadinessDto } from './ui-contracts'

// Owner-only, read-only guidance. No tokens, facts or guest text are read here.
// Registration and published FAQs are setup signals, not a claim of answer quality.
export async function readiness(env: ManagedEnv, tenantId: string): Promise<ReadinessDto> {
  const now = Date.now()
  const [state, p, live] = await Promise.all([
    tenantIntakeState(env, tenantId, now),
    db(env)
      .prepare(
        `SELECT COUNT(*) AS properties,COALESCE(SUM(mapped),0) AS mapped,COALESCE(SUM(confirmed),0) AS factsConfirmed,
   COALESCE(SUM(hasFaq),0) AS withFaq,COALESCE(SUM(mapped AND confirmed AND hasFaq),0) AS configured FROM (
   SELECT p.external_listing_id IS NOT NULL AS mapped,p.facts_confirmed=1 AND EXISTS(SELECT 1 FROM property_versions v WHERE v.tenant_id=p.tenant_id AND v.property_id=p.id AND v.revision=p.facts_revision) AS confirmed,
    EXISTS(SELECT 1 FROM faq_versions f WHERE f.tenant_id=p.tenant_id AND f.property_id=p.id AND f.revision=p.faq_revision) AS hasFaq
   FROM properties p WHERE p.tenant_id=?)`,
      )
      .bind(tenantId)
      .first<ReadinessDto['counts']>(),
    liveReviewStatus(env, tenantId),
  ])
  const counts = p ?? { properties: 0, mapped: 0, factsConfirmed: 0, withFaq: 0, configured: 0 },
    steps: ReadinessDto['steps'] = []
  const { canReceiveMail: intake, canJudge, gmail, mailboxCounts } = state
  const all = (n: number) => counts.properties > 0 && n === counts.properties
  steps.push({
    id: 'gmail',
    status: gmail === 'ok' ? 'ready' : 'action_required',
    label: 'Gmailを接続',
    view: 'connections',
    detail:
      gmail === 'not_connected'
        ? '問い合わせが届くGmailを接続してください。'
        : gmail === 'reconnect_required'
          ? '接続許可が切れています。同じGoogleアカウントで再接続してください。'
          : gmail === 'stalled'
            ? '新着監視の状態を確認してください。'
            : state.intake === 'ended' || state.intake === 'scheduled'
              ? 'Gmailは登録済みです。期間外のため新着監視は停止しています。'
              : 'Gmailは接続済みです。',
  })
  steps.push({
    id: 'property',
    status: counts.properties ? 'ready' : 'action_required',
    label: '物件を登録',
    view: 'properties',
    detail: counts.properties ? `${counts.properties}物件を登録済みです。` : '運営している物件名を登録してください。',
  })
  steps.push({
    id: 'matching',
    status: all(counts.mapped) ? 'ready' : 'action_required',
    label: '問い合わせと物件を結び付ける',
    view: 'properties',
    detail: `Airbnb物件IDを登録済み: ${counts.mapped}/${counts.properties}物件。登録すると新しい会話でも物件を選び直す負担を減らせます。`,
  })
  steps.push({
    id: 'facts',
    status: all(counts.factsConfirmed) ? 'ready' : 'action_required',
    label: '物件の事実を確認',
    view: 'properties',
    detail: `確認済み: ${counts.factsConfirmed}/${counts.properties}物件。設備・時間・場所を確認して保存してください。`,
  })
  steps.push({
    id: 'faq',
    status: all(counts.withFaq) ? 'ready' : 'action_required',
    label: 'FAQの回答を確認',
    view: 'properties',
    detail: `FAQ公開済み: ${counts.withFaq}/${counts.properties}物件。回答文と適用条件を確認してください。`,
  })
  const reasons: Record<typeof state.intake, string> = {
    active: '承認済みの範囲で新着を取り込みます。',
    partial: `一部停止中です。Gmail ${mailboxCounts.active}/${mailboxCounts.total}件で取り込んでいます。`,
    not_started: '新着の受付はまだ開始していません。「通知の状況」で受付を開始してください。',
    ended: '新着の受付期間は終了しています。',
    scheduled: '新着の受付期間はまだ始まっていません。',
    read_limit: '本文取得の上限に達しています。',
    gmail_reconnect: 'Gmailの再接続が必要です。',
    watch_stalled: 'Gmailの新着監視が止まっています。',
    paused: '受付は一時停止中です。「通知の状況」で再開できます。',
    unavailable: '新着の受付は未設定です。',
  }
  steps.push({
    id: 'intake',
    status: intake ? 'ready' : 'stopped',
    label: '新着の取り込み',
    view: 'notifications',
    detail: reasons[state.intake] + (!intake ? ' 新しい問い合わせはGmailかAirbnbで直接確認してください。' : ''),
  })
  const drafts = intake && counts.configured > 0 && canJudge
  steps.push({
    id: 'judgment',
    status: drafts ? 'ready' : 'stopped',
    label: '通常質問の返信案判定',
    view: counts.configured ? 'notifications' : 'properties',
    detail: !intake
      ? '新着の取り込みが止まっています。保存済みの案は確認できます。'
      : !canJudge
        ? 'AI判定の上限に達しています。取り込んだ問い合わせは要確認になります。'
        : !counts.configured
          ? '物件ID・物件の事実・FAQの確認が必要です。取り込んだ問い合わせはアプリで確認してください。'
          : '確認済みFAQを使って返信案を判定する設定です。',
  })
  const { line: lineState } = await intakeLineStatus(env, tenantId, intake, now)
  const line = lineState === 'active'
  const failed = live.notifications.failed + live.followUps.failed,
    pending = live.notifications.pending + live.followUps.pending
  const lineDetails: Record<typeof lineState, string> = {
    active: '返信案・要確認をLINEへ通知する設定です。',
    not_linked: 'LINE通知先が未連携です。',
    service_paused: 'LINE通知は停止しています。アプリで保存済みの案を確認できます。',
    stopped: 'LINE通知は停止しています。受付状態と通知設定を確認してください。',
    limit_reached: 'LINE公式アカウントの今月の通知枠に達しています。',
  }
  steps.push({
    id: 'line',
    status: line ? (failed ? 'action_required' : 'ready') : 'stopped',
    label: 'LINEへの通知',
    view: 'notifications',
    detail:
      lineDetails[lineState] +
      (failed ? ` 送れなかった通知が${failed}件あります。通知の状況を確認してください。` : '') +
      (pending ? ` 再試行待ちは${pending}件です。` : ''),
  })
  return { checkedAt: now, steps, counts, canReceiveMail: intake, canPrepareDrafts: drafts, canNotifyLine: line }
}
