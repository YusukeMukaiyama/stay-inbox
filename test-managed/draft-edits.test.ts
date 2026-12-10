import { describe, expect, it } from 'vitest'
import { draftEditPermille, editBucket, editDistance, SMALL_EDIT_MAX_PERMILLE } from '../src/managed/draft-edits'

// Plain dynamic programming over Unicode code points: slow, but obviously correct.
function reference(a: string, b: string): number {
  const x = Array.from(a),
    y = Array.from(b)
  let row = Array.from({ length: y.length + 1 }, (_, j) => j)
  for (let i = 1; i <= x.length; i++) {
    const next = [i]
    for (let j = 1; j <= y.length; j++)
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
    row = next
  }
  return row[y.length]
}
function random(seed: number) {
  let s = seed
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648
    return s / 2147483648
  }
}

describe('character edit distance', () => {
  it.each([
    ['', '', 0],
    ['', 'abc', 3],
    ['kitten', 'sitting', 3],
    ['駐車場は無料です', '駐車場は有料です', 1],
    ['Wi-Fi 🙂', 'Wi-Fi', 2],
    ['flaw', 'lawn', 2],
  ])('%s → %s', (a, b, d) => {
    expect(editDistance(String(a), String(b))).toBe(d)
    expect(editDistance(String(b), String(a))).toBe(d)
  })
  it('matches the reference on random text across one, two and many 32-character blocks', () => {
    const next = random(7),
      alphabets = [
        ['a', 'b', 'c'],
        ['駐', '車', '場', 'は', '無', '料', 'で', 'す'],
        ['a', 'い', '🙂', ' ', '\n'],
      ]
    for (let n = 0; n < 600; n++) {
      const letters = alphabets[n % alphabets.length],
        text = (length: number) => Array.from({ length }, () => letters[Math.floor(next() * letters.length)]).join('')
      const a = text(Math.floor(next() * 140)),
        b =
          next() < 0.3
            ? a.slice(0, Math.floor(next() * a.length)) +
              text(Math.floor(next() * 20)) +
              a.slice(Math.floor(next() * a.length))
            : text(Math.floor(next() * 140))
      expect(editDistance(a, b), JSON.stringify([a, b])).toBe(reference(a, b))
    }
  })
  it('stays exact on long drafts and finishes the longest saved size quickly', () => {
    const prepared = 'Wi-Fiのパスワードは部屋の案内をご確認ください。'.repeat(160),
      edited = 'こんにちは。' + prepared.slice(0, 990) + 'よろしくお願いします。'
    expect(editDistance(prepared.slice(0, 1000), edited)).toBe(reference(prepared.slice(0, 1000), edited))
    const started = performance.now()
    expect(editDistance(prepared.slice(0, 4000), 'x'.repeat(4000))).toBe(4000)
    expect(editDistance(prepared.slice(0, 4000), prepared.slice(1, 4000) + '!')).toBe(2)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('draft edit ratio', () => {
  it('returns no ratio when nothing was prepared, so a hand-written reply is not called an edit', () => {
    expect(draftEditPermille('', 'Hand written')).toBeNull()
    expect(draftEditPermille(' \n', 'Hand written')).toBeNull()
  })
  it('reports unchanged drafts as zero and any change as at least one per mille', () => {
    const prepared = 'a'.repeat(3999) + 'b'
    expect(draftEditPermille(prepared, prepared)).toBe(0)
    expect(draftEditPermille(prepared, 'a'.repeat(4000))).toBe(1)
    expect(draftEditPermille('abcd', 'wxyz')).toBe(1000)
    expect(draftEditPermille('Line one\nLine two', 'Line one\r\nLine two')).toBe(0)
    expect(draftEditPermille('Check-in is at 3 pm.', '')).toBe(1000)
  })
  it('classifies the stored number into unchanged, small and large edits', () => {
    expect(SMALL_EDIT_MAX_PERMILLE).toBe(200)
    expect([0, 1, 200, 201, 1000].map(editBucket)).toEqual(['unchanged', 'small', 'small', 'large', 'large'])
  })
})
