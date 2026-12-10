import { describe, expect, it } from 'vitest'
import { providerListingId, providerThreadUrl } from '../src/managed/listing'

// Link shapes follow the anonymized English fixture (a link around the listing photo) and
// the observed Japanese layout (a link around the listing name).
const photo = (id: string) =>
  `<a href="https://www.airbnb.com/rooms/${id}?source_impression_id=p3"><img src="https://a0.muscache.com/im/pictures/x.jpg" alt=""></a>`
const name = (id: string, text = 'テストハウス') => `<div><a href="https://www.airbnb.jp/rooms/${id}">${text}</a></div>`
const typed = (id: string) =>
  `<p>Is this the place? <a href="https://www.airbnb.com/rooms/${id}">https://www.airbnb.com/rooms/${id}</a></p>`

describe('the listing a notification links to', () => {
  it('reads the listing from the photo or name link Airbnb renders', () => {
    expect(providerListingId('<div>' + photo('41') + '</div>')).toBe('41')
    expect(providerListingId(name('222'))).toBe('222')
    expect(providerListingId(photo('7') + name('7', 'Sample House'))).toBe('7')
  })
  it('never counts a listing address that a guest typed', () => {
    expect(providerListingId(typed('999'))).toBeNull()
    expect(providerListingId(typed('999') + name('222'))).toBe('222')
    expect(providerListingId('<p>see airbnb.com/rooms/999</p>' + name('222'))).toBe('222')
    expect(providerListingId('<a href="https://www.airbnb.com/rooms/999">www.airbnb.com/rooms/999</a>')).toBeNull()
    expect(providerListingId('<a href="https://www.airbnb.com/rooms/5">airbnb&#46;com&#47;rooms&#47;5</a>')).toBeNull()
  })
  it('gives up when the links disagree, are empty or are not Airbnb listings', () => {
    expect(providerListingId(name('222') + photo('333'))).toBeNull()
    expect(providerListingId('<a href="https://www.airbnb.com/rooms/5"></a>')).toBeNull()
    expect(providerListingId('<a href="https://evil.example/rooms/222">テストハウス</a>')).toBeNull()
    expect(providerListingId('<a href="https://www.airbnb.com.evil.example/rooms/222">テストハウス</a>')).toBeNull()
    expect(providerListingId('<a href="https://www.airbnb.com/hosting/thread/1">Reply</a>')).toBeNull()
    expect(providerListingId('')).toBeNull()
    expect(providerListingId(undefined)).toBeNull()
  })
})

// The reply button of the anonymized English fixture, and its Japanese label.
const reply = (id: string, text = 'Reply', host = 'www.airbnb.com') =>
  `<a href="https://${host}/hosting/thread/${id}?thread_type=home_booking&amp;inbox_type=host&amp;c=.pi80.x&amp;euid=0" target="_blank"><span>${text}</span></a>`
describe("the conversation behind Airbnb's reply button", () => {
  it('reads one conversation from the labelled reply button, without tracking parameters', () => {
    expect(providerThreadUrl(reply('1234567890'))).toBe('https://www.airbnb.com/hosting/thread/1234567890')
    expect(providerThreadUrl(reply('111', '返信', 'www.airbnb.jp'))).toBe('https://www.airbnb.jp/hosting/thread/111')
    expect(providerThreadUrl(reply('111', '返信', 'airbnb.jp') + reply('111'))).toBeNull()
    expect(providerThreadUrl(reply('42') + reply('42', 'Open conversation'))).toBe(
      'https://www.airbnb.com/hosting/thread/42',
    )
  })
  it('never uses an address a guest typed, a different conversation or another domain', () => {
    expect(
      providerThreadUrl(
        '<a href="https://www.airbnb.com/hosting/thread/999">https://www.airbnb.com/hosting/thread/999</a>',
      ),
    ).toBeNull()
    expect(
      providerThreadUrl(
        '<a href="https://www.airbnb.com/hosting/thread/999">www.airbnb.com/hosting/thread/999</a>' + reply('42'),
      ),
    ).toBe('https://www.airbnb.com/hosting/thread/42')
    expect(providerThreadUrl(reply('42') + reply('43'))).toBeNull()
    expect(providerThreadUrl(reply('42', ''))).toBeNull()
    expect(providerThreadUrl(reply('42', 'Reply', 'www.airbnb.co.uk'))).toBeNull()
    expect(providerThreadUrl(reply('42', 'Reply', 'www.airbnb.com.evil.example'))).toBeNull()
    expect(providerThreadUrl('<a href="https://evil.example/hosting/thread/42">Reply</a>')).toBeNull()
    expect(providerThreadUrl('<p>hosting/thread/42</p>')).toBeNull()
    expect(providerThreadUrl(undefined)).toBeNull()
  })
})
