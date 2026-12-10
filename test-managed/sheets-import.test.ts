import { it, expect } from 'vitest'
import { sheetId, listingId, parseSheetTables } from '../src/managed/sheets-import'
const header = ['id', 'language', 'category', 'patterns', 'template', 'auto_send_ok']
it('accepts canonical Sheet and Airbnb links without fetching their contents', () => {
  expect(sheetId('https://docs.google.com/spreadsheets/d/' + 'A'.repeat(40) + '/edit?usp=sharing')).toBe('A'.repeat(40))
  expect(listingId('https://www.airbnb.jp/rooms/123456?guests=2')).toBe('123456')
  expect(listingId('123456')).toBe('123456')
  for (const s of [
    'https://evil.test/rooms/123',
    'https://www.airbnb.com@evil.test/rooms/123',
    'https://www.airbnb.com:444/rooms/123',
  ])
    expect(() => listingId(s)).toThrow('listing_url_invalid')
})
it('validates duplicate keys, formulas, facts/FAQ bounds and safe import flags', () => {
  const faq = [header, ['wifi', 'en', 'wifi', 'wifi|password', 'Wi-Fi: {{wifi_ssid}}', 'true']]
  expect(
    parseSheetTables(
      [
        ['key', 'value'],
        ['wifi_ssid', 'Guest'],
      ],
      faq,
    ).faqs[0].autoSendOk,
  ).toBe(false)
  expect(() =>
    parseSheetTables(
      [
        ['key', 'value'],
        ['wifi_ssid', '=secret'],
      ],
      faq,
    ),
  ).toThrow('sheets_formula_rejected')
  expect(() =>
    parseSheetTables(
      [
        ['key', 'value'],
        ['wifi_ssid', 'one'],
        ['wifi_ssid', 'two'],
      ],
      faq,
    ),
  ).toThrow('sheets_keys_duplicate')
  expect(() =>
    parseSheetTables([['key', 'value'], ...Array.from({ length: 41 }, (_, i) => ['x' + i, 'value'])], faq),
  ).toThrow('sheets_rows_exceeded')
  expect(() =>
    parseSheetTables(
      [['key', 'value']],
      [header, ['wifi', 'en', 'wifi', 'wifi', 'answer'], ['wifi', 'en', 'wifi', 'wifi', 'answer']],
    ),
  ).toThrow('faq_ids_duplicate')
})
