import { expect, it } from 'vitest'
import { isPhotoOnlyNotice } from '../src/managed/notification-policy'
import { structureNotification } from '../src/managed/notification-structure'

const content = (text: string, translation = '') => {
  const lines = [
    'Reservation for Synthetic House',
    'For your protection and safety, always communicate through Airbnb.',
    'Synthetic Guest',
    'Booker',
    text,
    'Reply',
    'You can also respond by replying directly to this email.',
    'Synthetic House',
    'House hosted by Synthetic Host',
    'Check-in',
    'October 20, 2026',
    '4:00 PM',
    'Check-out',
    'October 22, 2026',
    '10:00 AM',
    'Guests',
    '2 adults',
  ].flatMap(line => line.split('\n'))
  const structure = structureNotification(lines)
  if (translation) return { authenticated: true, body: lines.join('\n') + '\n' + translation, structure }
  return { authenticated: true, body: lines.join('\n'), structure }
}
it.each(['写真を送信しました', '写真を送信しました\n写真を送信しました'])(
  'suppresses only an authenticated, fully checked photo-only notice: %s',
  text => {
    expect(isPhotoOnlyNotice(content(text))).toBe(true)
  },
)
it.each([
  '写真を送信しました\nどこに置けばよいですか？',
  '質問の写真を送信しました',
  '動画を送信しました',
  '写真を送信しました\nI cannot get in.',
])('retains text, requests, unknown media and emergencies: %s', text => {
  expect(isPhotoOnlyNotice(content(text))).toBe(false)
})
it('never suppresses an unauthenticated, mismatched or unknown structure', () => {
  const c = content('写真を送信しました')
  expect(isPhotoOnlyNotice({ ...c, authenticated: false })).toBe(false)
  expect(isPhotoOnlyNotice({ ...c, body: c.body + '\nWhere is the key?' })).toBe(false)
  expect(isPhotoOnlyNotice({ ...c, structure: undefined })).toBe(false)
  expect(isPhotoOnlyNotice({ ...c, structure: { ...c.structure, warnings: ['unknown_warning'] } })).toBe(false)
})
