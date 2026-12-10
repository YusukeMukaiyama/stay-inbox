import { describe, it, expect } from 'vitest'
import { normalizeArchive, type ArchiveFiles } from '../scripts/managed/airbnb-archive'
import { intakeProperty } from '../scripts/managed/archive-intake-context'

function fixture(): ArchiveFiles {
  const ms = Array.from({ length: 20 }, (_, i) => ({
    message: {
      id: i + 1,
      accountId: 2,
      accountType: 'user',
      contentType: 'TextContent',
      createdAt: '2026-05-01T00:00:00Z',
    },
    messageContent: { textContent: { body: 'Host instructions' } },
  }))
  const threads = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1,
    messageThreadParticipants: [
      { accountId: 1, accountType: 'user' },
      { accountId: 2, accountType: 'user' },
    ],
    messagesAndContents: ms.slice(i * 4, i * 4 + 4),
  }))
  threads[0].messagesAndContents.push({
    message: {
      id: 100,
      accountId: 9,
      accountType: 'user',
      contentType: 'TextContent',
      createdAt: '2026-06-01T00:00:00Z',
    },
    messageContent: { textContent: { body: 'Can I check in early?' } },
  })
  return {
    messages: { messageThreads: threads },
    profile: { user: { id: 1 } },
    listings: { listings: [{ id: 10, nickname: 'Plum Stay' }] },
    templates: { templates: [] },
    reservations: { reservations: [] },
  }
}
describe('Identity available when a question arrives', () => {
  it('does not use a later provider card even if the final thread identity is clear', () => {
    const f = fixture()
    f.messages.messageThreads[0].messagesAndContents.push({
      message: { id: 101, accountType: 'service', contentType: 'MessageContent', createdAt: '2026-06-02T00:00:00Z' },
      messageContent: { messageContentV2: { content: 'MessageContent{hosting_id=10}' } },
    })
    const c = normalizeArchive(f).cases[0]
    expect(c.property).toBe('梅')
    expect(intakeProperty(c, f).property).toBeNull()
  })
  it('uses the earlier provider identity and records the source message', () => {
    const f = fixture()
    f.messages.messageThreads[0].messagesAndContents[0].messageContent = {
      messageContentV2: { content: 'MessageContent{hosting_id=10}' },
    }
    const r = intakeProperty(normalizeArchive(f).cases[0], f)
    expect(r.property).toBe('梅')
    expect(r.evidence).toHaveLength(1)
  })
  it('cannot bind identity from a pasted link in the question', () => {
    const f = fixture()
    f.messages.messageThreads[0].messagesAndContents.at(-1).messageContent.textContent.body =
      'Is https://www.airbnb.com/rooms/10 yours?'
    expect(intakeProperty(normalizeArchive(f).cases[0], f).property).toBeNull()
  })
})
