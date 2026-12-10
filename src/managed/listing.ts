// The Airbnb listing a notification is about, read only from links that Airbnb itself
// renders around the listing photo or the listing name. A listing address that a guest
// types is shown as its own address text, so a link whose text looks like an address never
// counts. Links to different listings, or none, give null: the conversation then waits for
// a person to confirm its property.
const LINK = /<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a\s*>/gi
const LISTING = /^https?:\/\/(?:www\.|[a-z]{2}\.)?airbnb\.[a-z]{2,3}(?:\.[a-z]{2})?\/rooms\/(\d{1,20})(?=[/?#]|$)/i
const ADDRESS = /https?:|www\.|airbnb\.|\/rooms\//i

function visibleText(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d{1,7});/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

export function providerListingId(html: string | null | undefined): string | null {
  if (!html) return null
  const found = new Set<string>()
  for (const [, , href, inner] of html.matchAll(LINK)) {
    const id = href.replace(/&amp;/gi, '&').match(LISTING)?.[1]
    if (!id) continue
    const text = visibleText(inner)
    // A photo link has no text of its own; any other link must show the listing's name.
    if (text ? ADDRESS.test(text) : !/<img\b/i.test(inner)) continue
    found.add(id)
  }
  return found.size === 1 ? [...found][0] : null
}

// The conversation that Airbnb's own reply button opens, read the same way: the link must carry
// a label (not an address a guest typed), and every such link must name one conversation. Only
// airbnb.com and airbnb.jp are used, rebuilt without tracking parameters.
const THREAD = /^https?:\/\/(?:www\.)?airbnb\.(com|jp)\/hosting\/thread\/(\d{1,20})(?=[/?#]|$)/i
export function providerThreadUrl(html: string | null | undefined): string | null {
  if (!html) return null
  const found = new Set<string>()
  for (const [, , href, inner] of html.matchAll(LINK)) {
    const match = href.replace(/&amp;/gi, '&').match(THREAD)
    if (!match) continue
    const text = visibleText(inner)
    if (!text || ADDRESS.test(text)) continue
    found.add(`https://www.airbnb.${match[1].toLowerCase()}/hosting/thread/${match[2]}`)
  }
  return found.size === 1 ? [...found][0] : null
}
