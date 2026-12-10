// Shared response contracts; this file has no Worker or browser runtime dependency.
export type UiRole = 'owner' | 'reviewer' | 'viewer'
export interface UatSheetDto {
  connected: boolean
  active: boolean
  url: string | null
  startedAt: number | null
  endsAt: number | null
  lastSyncedAt: number | null
  lastError: string | null
}
export interface NotificationSettingsDto {
  revision: number
  configured: boolean
  enabled: boolean
  batchMinutes: number
  lineReminders: boolean
  monthlyStopAt: number
  legacyLineCount: number
  emailAvailable: boolean
  lineAccount: { configured: boolean; officialId: string | null; webhookUrl: string }
  month: { key: string; used: number | null; emailOnly: boolean }
  recipients: {
    id: string
    name: string
    email: string | null
    emailEnabled: boolean
    lineEnabled: boolean
    operator: boolean
    emailReady: boolean
    lineLinked: boolean
    pairPending: boolean
    pairReceived: boolean
  }[]
}
export type UiMode = 'draft_only' | 'manual' | 'auto'
export type UiCategory = 'wifi' | 'checkin' | 'checkout' | 'parking' | 'amenities' | 'directions' | 'house_rules'
export interface FaqDto {
  id: string
  language: 'en' | 'ja'
  category: UiCategory
  patterns: string[]
  template: string
  autoSendOk: boolean
  reviewedTranslations?: { sourceTemplate: string; texts: Partial<Record<'zh-Hans' | 'zh-Hant' | 'ko', string>> }
}
export interface PropertyDto {
  id: string
  tenant_id: string
  name: string
  external_listing_id: string | null
  mode: UiMode
  config_revision: number
  facts_revision: number
  faq_revision: number
  facts_confirmed: number
}
export interface MeDto {
  tenantId: string
  userId: string
  role: UiRole
  csrf: string
  organizations: { id: string; name: string; role: UiRole }[]
  sendEnabled: boolean
  autoReleased: boolean
  draftsEnabled: boolean
  setupRequired?: boolean
  operator?: boolean
  betaEnabled?: boolean
  questionsOnlyLine?: boolean
  referenceRepliesAlpha?: boolean
}
export interface BetaMailboxDto {
  managedNotifications?: boolean
  connectionId: string
  revision: number
  enabled: boolean
  active: boolean
  startedAt: number | null
  endsAt: number | null
  limits: { reads: number; jev: number; line: number }
  lineLinked: boolean
  pairPending: boolean
  pairReceived: boolean
  lineAvailable: boolean
  pairingAvailable: boolean
}
export interface CoverageDto {
  checkedAt: number
  listed: number
  saved: number
  ignored: number
  unrecordedCandidates: number
  truncated: boolean
  after: number
  before: number
}
export interface FactsResponseDto {
  facts: Record<string, string>
  revision: number
  confirmed: boolean
}
export interface FaqsResponseDto {
  faqs: FaqDto[]
  revision: number
}
export interface TemplateDraftOptionsDto {
  propertyId: string
  configRevision: number
  factsRevision: number
  faqRevision: number
  humanReviewRequired: true
  templates: { faqId: string; language: 'en' | 'ja'; label: string; preview: string }[]
}
export type InquiryLabel = 'faq_answerable' | 'faq_missing' | 'human_required' | 'not_question' | 'unknown'
export type DraftQuality = 'correct' | 'incorrect' | 'unknown' | 'no_draft'
export interface ReplyUsageDto {
  use: 'unrecorded' | 'unchanged' | 'edited' | 'not_used'
  reason: 'unrecorded' | 'no_draft' | 'insufficient' | 'human_judgment' | 'other_reply' | 'other'
  airbnbReply: 'unrecorded' | 'not_replied' | 'replied'
  measurement: 'self_report'
}
export interface InboxEvaluationDto {
  preparedDraftSource?: 'template' | 'provisional' | 'generated' | 'human' | 'none'
  sourceKey: string
  revision: number
  propertyId: string | null
  faqRevision: number | null
  preparedDraft: string | null
  judgmentVersionsMatch: boolean
  faqs: { faqId: string; language: 'en' | 'ja'; label: string; preview: string }[]
  saved: {
    label: InquiryLabel
    expectedFaqId: string | null
    draftQuality: DraftQuality
    evaluatedAt: number
    stale: boolean
    reviewSeconds?: number | null
    replyUsage?: ReplyUsageDto | null
    replyUsageInvalid?: boolean
  } | null
}
export interface EvaluationSummaryDto {
  days: number
  since: number
  sampleLimit: number
  retained: number
  labeled: number
  inspected: number
  truncated: boolean
  excluded: { stale: number; versionsChanged: number; unmeasured: number; unreadable: number }
  labels: Record<InquiryLabel, number>
  faqDrafts: { eligible: number; correct: number; incorrect: number; none: number; unrated: number }
  nonFaqWithDraft: number
  reviewEffort?: { sample: number; medianSeconds: number | null; measurement: 'self_report' }
  usage?: {
    sample: number
    use: Record<ReplyUsageDto['use'], number>
    airbnbReply: Record<ReplyUsageDto['airbnbReply'], number>
    measurement: 'self_report'
    invalid?: number
  }
}
export interface MemberDto {
  user_id: string
  role: UiRole
  // Owners see each member's Google address; others see roles only.
  email?: string | null
}
export interface MemberInvitationDto {
  id: string
  email: string
  role: 'reviewer' | 'viewer'
  expiresAt: number
  claimed: boolean
}
export interface ConnectionDto {
  id: string
  email: string
  status: 'active' | 'degraded' | 'reconnect_required' | 'disconnected'
  watchExpiresAt: number | null
  lastSyncAt: number | null
  lastError: string | null
}
// Fixed Japanese labels only: what the inquiry is about and what a person has to decide.
export interface ReviewFocusDto {
  topic: string | null
  checks: string[]
}
export interface InquiryReadingDto {
  source: 'japanese_original' | 'provider_translation'
  text: string
}
export interface ReplyEvidenceDto {
  englishForReview?: string
  propertyName: string
  current: boolean
  edited: boolean
  answeredTopics: string[]
  reviewQuestions: string[]
  sources: { faqId: string; label: string; answer: string }[]
}
export interface ConversationContextDto {
  // Later received saved records are separate from the historical text below.
  // This bounded list does not claim to represent the latest Airbnb conversation.
  newer?: { id: string; receivedAt: number; status: InboxDto['status'] }[]
  entries: {
    id: string
    receivedAt: number
    status: InboxDto['status']
    text: string
    textSource: 'guest' | 'notification'
    translation: string
    savedDraft: string
    propertyVersionsMatch: boolean
  }[]
  truncated: boolean
  unreadable: number
}
export interface InquiryBriefDto {
  unansweredDetails?: { question: string; kind: 'faq_missing' | 'host_action' | 'uncertain'; reason: string }[]
  questions: string[]
  decisions: string[]
  answerable: string[]
  unanswered: string[]
  remainingQuestionCount: number
  remainingDecisionCount: number
  partCount: number
  sourceCount: number
  delivery: 'unsent' | 'sent' | 'sending' | 'unknown' | 'closed'
  deliveryLabel: string
}
export interface LinePreviewDto {
  heading: string[]
  body: string[]
  lineEnabled: boolean
  sendPerformed: false
}
export interface SharedWorkDto {
  state: 'pending' | 'in_progress' | 'handoff' | 'done'
  assigneeId: string | null
  assigneeLabel: string | null
  note: string
  revision: number
  updatedAt: number
  updatedBy: string | null
  origin: 'manual' | 'submission_review'
}
export interface SharedWorkResponseDto {
  work: SharedWorkDto | null
  members: { userId: string; label: string; role: 'owner' | 'reviewer' }[]
}
export type ReferenceValuesDto = {
  kind: 'prediction'
  confirmedAssumptionIds: string[]
  valuesJa: string[]
  assumptionsApproved: true
}
export interface ReferenceProposalDto {
  version: 'reference-prediction-v1'
  kind: 'prediction'
  language: 'ja' | 'en' | 'zh-Hans' | 'zh-Hant' | 'ko'
  languageNeedsReview?: boolean
  summaryJa: string
  checksJa: string[]
  knownFactsJa: string[]
  assumptions: {
    id: string
    labelJa: string
    kind: string
    suggestedJa: string
    reasonJa: string
    basis: 'current_rule' | 'past_answer' | 'general_guess'
    sourceIds: string[]
    scope: 'standing' | 'this_case'
  }[]
  conditionJa: string
  replyJa: string
  // The reply in order; a sentence with an assumptionId is that check's confirmed value.
  replyPartsJa: { textJa: string; assumptionId: string | null }[]
  replyNative: string
}
export interface ReferenceReviewDto {
  sourceKey: string
  revisionKey: string
  proposal: ReferenceProposalDto
  confirmed: { values: ReferenceValuesDto; replyJa: string; replyNative: string; at: number } | null
}
export interface InboxDto {
  reference?: ReferenceReviewDto | null
  referenceFailure?: 'quota_exhausted' | 'timeout'
  sharedWork?: SharedWorkDto | null
  work?: {
    kind: 'urgent' | 'reply' | 'action' | 'check' | 'host_reply' | 'record' | 'done'
    label: string
    nextAction: string
  }
  conversation?: { key: string; mailboxKey: string } | null
  hostReplyCandidate?: {
    receivedAt: number
    canRetry?: boolean
    hostReplies?: { text: string; sentAt: number }[]
    assessed?: boolean
    matches?: { question: string; status: 'answered' | 'unanswered' | 'uncertain' }[]
  } | null
  id: string
  propertyId: string | null
  suggestedListingId: string | null
  status: 'review' | 'draft_only' | 'auto_ready' | 'sending' | 'sent' | 'send_unknown' | 'closed'
  reason: string
  urgent: boolean
  createdAt: number
  content: {
    subject: string
    body: string
    draft: string
    listingId?: string
    // When Gmail received the notification; the list shows it instead of the import time.
    internalDate?: number
    airbnbThreadUrl?: string
    provisionalKind?: 'holding' | 'proposal'
    draftSource?: 'template' | 'provisional' | 'generated' | 'human' | 'none'
  } | null
  // Absent from a server that predates it; null when the stored judgment names nothing.
  focus?: ReviewFocusDto | null
  brief?: InquiryBriefDto | null
  sourceReviewRequired?: boolean
  // Authenticated app only. This is source text, never a newly invented translation.
  reading?: InquiryReadingDto | null
  evidence?: ReplyEvidenceDto | null
  resolution?: {
    kind: 'faq' | 'partial' | 'missing' | 'unclear'
    replyLanguage: 'en' | 'ja' | 'zh-Hans' | 'zh-Hant' | 'ko'
    guestLanguage: 'en' | 'ja' | 'other'
    languageConfirmed?: boolean
    questions: string[]
  } | null
}
export interface InboxPageDto {
  items: InboxDto[]
  next: { time: number; id: string; urgent?: 0 | 1 } | null
  scope: 'page'
}
export interface HostFaqLearningDto {
  propertyId: string
  propertyName: string
  state: 'learned' | 'deferred' | 'failed' | 'processing' | 'unrecorded'
  reason: string
  question: string
  hostReplies: { text: string; sentAt: number }[]
  faqIds: string[]
  currentFaqIds: string[]
  source: { inboxId: string; noticeId: string; sourceKey: string; noticeKey: string } | null
  candidate: { language: 'en' | 'ja'; question: string; answer: string } | null
  pending?: { language: 'en' | 'ja'; question: string; answer: string; reason?: 'verification' }[]
}
export interface AuditDto {
  id: string
  inbox_id?: string | null
  tenant_id: string
  created_at: number
  event: string
  result: string
  actor_id: string
  faq_revision: number | null
  config_revision: number | null
  facts_revision: number | null
  decision_json: string | null
}
export interface OperationsDto {
  connections: { active: number; degraded: number; reconnectRequired: number; watchExpiring: number; syncStale: number }
  inbox: { urgentReviews: number; sendUnknown: number; oldestUnresolvedAt: number | null }
  usage: { metric: string; value: number }[]
}
export interface DeliveryCounts {
  pending: number
  accepted: number
  failed: number
}
export interface LiveReviewDto {
  mailboxes?: (LiveReviewDto & { connectionId: string })[]
  enabled: boolean
  active: boolean
  lineEnabled: boolean
  after: number | null
  before: number | null
  lineCountsRetries?: boolean
  limits: { reads: number; jev: number; line: number }
  usage: { reads: number; jev: number; line: number }
  notifications: DeliveryCounts
  followUps: DeliveryCounts
  emailNotifications: DeliveryCounts
  emailFollowUps: DeliveryCounts
  unassignedNotifications: number
  lineFallbackToEmail: number
  lineCancelledBeforeAttempt: number
  // Optional only for older servers. This is provider acceptance, never delivery/read receipt.
  quotaNotice?: 'pending' | 'accepted' | 'failed' | null
}
export interface ReadinessDto {
  checkedAt: number
  steps: {
    id: 'gmail' | 'property' | 'matching' | 'facts' | 'faq' | 'intake' | 'judgment' | 'line'
    status: 'ready' | 'action_required' | 'stopped'
    label: string
    detail: string
    view: 'connections' | 'properties' | 'notifications'
  }[]
  counts: { properties: number; mapped: number; factsConfirmed: number; withFaq: number; configured: number }
  canReceiveMail: boolean
  canPrepareDrafts: boolean
  canNotifyLine: boolean
}
// Owner-only response measurement. Counts, medians and ratios only: never mail text.
export interface InboxMetricsDto {
  days: number
  since: number
  overdueAfterMinutes: number
  smallEditMaxPercent: number
  counts: {
    received: number
    notified: number
    opened: number
    handled: number
    open: number
    overdue: number
    nonQuestion?: number
    replyUndetected?: number
    actionOnly?: number
    replyAwaitingConfirmation?: number
  }
  medians: {
    notifiedToOpened: { medianMs: number | null; sample: number }
    notifiedToHandled: { medianMs: number | null; sample: number }
  }
  edits: { unchanged: number; small: number; large: number; noPreparedDraft: number; notSaved: number }
}

export interface SetupDto {
  assisted: boolean
  servicePaused: boolean
  properties: { id: string; name: string; revision: number; ready: boolean; confirmed: boolean }[]
  defaults: { days: number; maxMessages: number; maxJevCalls: number; maxNotifications: number }
}
export interface ImportPreviewDto {
  previewId: string
  expectedConfigRevision: number
  expiresAt: number
  facts: Record<string, string>
  faqs: FaqDto[]
  beforeFacts: Record<string, string>
  beforeFaqs: FaqDto[]
  missingFacts: string[]
  changes: { facts: string[]; faqs: string[] }
  sourceUrl: string
  published: false
}

// Intake state for every member (GET /api/status): fixed states and counts only.
export interface StatusDto {
  notificationRouting?: { enabled: boolean; recipients: number; emailOnly: boolean }
  checkedAt: number
  intake:
    | 'active'
    | 'partial'
    | 'paused'
    | 'ended'
    | 'scheduled'
    | 'not_started'
    | 'read_limit'
    | 'gmail_reconnect'
    | 'watch_stalled'
    | 'unavailable'
  mailboxCounts?: { active: number; total: number }
  startedAt: number | null
  endsAt: number | null
  gmail: 'ok' | 'reconnect_required' | 'stalled' | 'not_connected'
  line: 'active' | 'not_linked' | 'service_paused' | 'stopped' | 'limit_reached'
  usage: { reads: number; jev: number; line: number } | null
  limits: { reads: number; jev: number; line: number } | null
  inbox: {
    open: number
    openConversations?: number
    urgent: number
    drafts: number
    nonQuestion?: number
    replyUndetected?: number
    actionOnly?: number
    replyAwaitingConfirmation?: number
  }
  // Owner only: the LINE Official Account's messages this month, shared by all recipients.
  lineMonth?: { used: number; limit: number | null } | null
}

export interface DailyAuditDto {
  enabled: boolean
  scheduleJa: string
  autoFixEnabled: false
  findingsTruncated: boolean
  runs: {
    id: string
    runDay: string
    windowStart: number
    windowEnd: number
    status: string
    createdAt: number
    completedAt: number | null
    mailState: string
    report: {
      summaryJa: string
      aiStatus: string
      counts: {
        records: number
        accepted: number
        failed: number
        linePartiallySent?: number
        unknown: number
        sampled: number
        unreadable: number
        unsampled: number
        newFindings: number
        learnedFaqReuse?: { acceptedInquiries: number; trackedCopyable: number }
        lineScheduleTiming?: {
          measured: number
          overMinute: number
          longestMs: number | null
        }
      }
      collectionTruncated: boolean
      limitationsJa: string[]
    } | null
  }[]
  findings: {
    id: string
    category: string
    severity: string
    status: string
    revision: number
    firstSeenAt: number
    lastSeenAt: number
    details: {
      titleJa: string
      evidenceJa: string
      causeJa: string
      suggestedActionJa: string
      verificationJa: string[]
      files: string[]
      inboxIds: string[]
      noteJa: string
    } | null
  }[]
}
