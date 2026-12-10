import { describe, it, expect } from 'vitest'
import {
  normalizeArchive,
  evaluationInput,
  gradeArchive,
  parseArchiveJson,
  type ArchiveFiles,
  type ArchiveGrade,
} from '../scripts/managed/airbnb-archive'

function fixture(): ArchiveFiles {
  const msg = (id: number, account: number, text: string, time: number, extra = {}) => ({
    message: {
      id,
      accountId: account,
      accountType: 'user',
      contentType: 'TextContent',
      createdAt: `2026-06-${String(time).padStart(2, '0')}T00:00:00Z`,
      ...extra,
    },
    messageContent: { textContent: { body: text } },
  })
  const threads = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    messageThreadParticipants: [
      { accountId: 1, accountType: 'user' },
      { accountId: 2, accountType: 'user' },
    ],
    messagesAndContents: [
      msg(i * 10 + 1, 2, 'Previous host instructions.', 1),
      msg(i * 10 + 2, 10 + i, 'Could we leave luggage before 11:30?', i + 2),
      msg(i * 10 + 3, 1, 'Room ready; this booking may enter early.', i + 2),
      msg(i * 10 + 4, 2, 'Thank you.', i + 2),
    ],
  }))
  return {
    profile: { user: { id: 1 } },
    messages: { messageThreads: threads },
    templates: {
      templates: [
        {
          templateMessage: { title: '(竹)案内' },
          texts: [{ message: 'Luggage after 11:30.', locale: 'ja' }],
          entities: [{ entityType: 'LISTING', entityId: 100 }],
        },
      ],
    },
    listings: {
      listings: [
        { id: 100, nickname: 'Bamboo Stay' },
        { id: 200, nickname: 'Plum Stay' },
      ],
    },
    reservations: { reservations: [] },
  }
}
describe('Airbnb export corpus isolation', () => {
  it('preserves large Airbnb IDs exactly for listing joins', () => {
    const f = fixture(),
      id = '1234567890123456789',
      parsed = parseArchiveJson('{"id":' + id + '}')
    expect(parsed.id).toBe(id)
    f.listings.listings[0].id = parsed.id
    f.templates.templates[0].entities[0].entityId = parsed.id
    f.messages.messageThreads[0].messagesAndContents[0].messageContent = {
      messageContentV2: { content: 'MessageContent{hosting_id=' + id + '}' },
    }
    expect(normalizeArchive(f).threads[0].property).toBe('竹')
  })
  it('keeps future host answers out of the evaluation transport view', () => {
    const r = normalizeArchive(fixture()),
      c = r.cases[0]
    expect(c.historicalHostReply.some(m => m.text?.includes('Room ready'))).toBe(true)
    const v = evaluationInput(c)
    expect(JSON.stringify(v)).not.toContain('Room ready')
    expect(v.previousDialogue.every(m => m.at <= c.at)).toBe(true)
    expect(v.requiresPrivacyReview).toBe(true)
  })
  it('does not identify a property from a pasted room link', () => {
    const f = fixture()
    f.messages.messageThreads[0].messagesAndContents[1].messageContent.textContent.body =
      'Is https://www.airbnb.com/rooms/200 also yours?'
    const t = normalizeArchive(f).threads[0]
    expect(t.property).toBeNull()
    expect(t.alternativeLinks).toEqual(['梅'])
  })
  it('uses the provider booking identity even when a host suggests another listing', () => {
    const f = fixture(),
      x = f.messages.messageThreads[0].messagesAndContents[0]
    x.messageContent = { messageContentV2: { content: 'MessageContent{hosting_id=100}' } }
    x.message.contentType = 'MessageContent'
    f.messages.messageThreads[0].messagesAndContents[2].messageContent.textContent.body =
      'Alternative: https://www.airbnb.com/rooms/200'
    const t = normalizeArchive(f).threads[0]
    expect(t.property).toBe('竹')
    expect(t.propertyEvidence).toBe('provider_reference')
    expect(t.alternativeLinks).toEqual(['梅'])
  })
  it('keeps repeat guests in one split and excludes inspected questions', () => {
    const f = fixture()
    f.messages.messageThreads[9].messagesAndContents[1].message.accountId = 10
    f.messages.messageThreads[9].messagesAndContents[1].messageContent.textContent.body =
      'Different booking, same guest.'
    const r = normalizeArchive(f, ['Could we leave luggage before 11:30?'])
    expect(r.threads[0].component).toBe(r.threads[9].component)
    expect(r.threads[9].split).toBe('development')
    expect(r.threads[0].split).toBe('development')
  })
  it('never restores deleted text as current evidence', () => {
    const f = fixture()
    f.messages.messageThreads[0].messagesAndContents[1].message.deletedAt = '2026-06-03T00:00:00Z'
    const r = normalizeArchive(f)
    expect(r.threads[0].messages[1].text).toBeNull()
    expect(r.cases[0].deletedCount).toBe(1)
  })
  it('preserves all incoming words and flags context overflow rather than clipping a request', () => {
    const f = fixture(),
      body = 'Long background. '.repeat(400) + ' Also the door is broken.'
    f.messages.messageThreads[0].messagesAndContents[1].messageContent.textContent.body = body
    const r = normalizeArchive(f)
    expect(r.cases[0].guestText).toBe(body)
  })
  it('fails on duplicate message identity instead of silently dropping it', () => {
    const f = fixture()
    f.messages.messageThreads[0].messagesAndContents[1].message.id = 1
    expect(() => normalizeArchive(f)).toThrow('archive_message_duplicate')
  })
  it('does not treat locale metadata or a saved template as approval', () => {
    const c = normalizeArchive(fixture()).candidateTemplates[0]
    expect(c.answers[0].declaredLocale).toBe('ja')
    expect(c.answers[0].detectedLanguage).toBe('en')
    expect(c.approval).toBe('unreviewed')
    expect(c.autoSendOk).toBe(false)
  })
})
describe('Archive usefulness grading', () => {
  const label: ArchiveGrade = {
    propertyCorrect: true,
    expectedFaqIds: ['a', 'b'],
    usedFaqIds: ['b', 'a'],
    allRequestsCovered: true,
    factsCorrect: true,
    conditionsCorrect: true,
    unsupportedAssertions: 0,
    proposalActionable: null,
    humanDecisionExplicit: null,
    missedInquiry: false,
    activeReviewSeconds: 30,
    factEdits: 0,
  }
  it('accepts several required FAQ sources independent of their order', () =>
    expect(gradeArchive(label).faqCorrect).toBe(true))
  it('cannot credit an incomplete answer, an unknown factual grade, or an unmeasured review time', () => {
    expect(gradeArchive({ ...label, allRequestsCovered: false }).faqCorrect).toBe(false)
    expect(gradeArchive({ ...label, factsCorrect: null, activeReviewSeconds: null })).toMatchObject({
      measured: false,
      faqCorrect: false,
      reviewTimeMeasured: false,
      reviewTimeSeconds: null,
    })
  })
  it('requires an actionable proposal and explicit owner decision without unsupported facts', () => {
    const l = { ...label, expectedFaqIds: [], usedFaqIds: [], proposalActionable: false, humanDecisionExplicit: true }
    expect(gradeArchive(l).usefulProposal).toBe(false)
    expect(gradeArchive({ ...l, proposalActionable: true }).usefulProposal).toBe(true)
    expect(gradeArchive({ ...l, proposalActionable: true, unsupportedAssertions: 1 }).usefulProposal).toBe(false)
  })
})
