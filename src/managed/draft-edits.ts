// How much a person changed the prepared reply before saving it. Callers keep both
// texts encrypted; only the resulting number may be stored, logged or aggregated.
export const SMALL_EDIT_MAX_PERMILLE = 200
export type EditBucket = 'unchanged' | 'small' | 'large'

// Levenshtein distance over Unicode code points. Common ends are trimmed first;
// the rest uses Myers' bit-vector algorithm in 32-row blocks (Hyyrö's block
// variant), so a 4000-character draft costs blocks*length steps, not length².
export function editDistance(a: string, b: string): number {
  let x = Array.from(a),
    y = Array.from(b),
    start = 0,
    endX = x.length,
    endY = y.length
  while (start < endX && start < endY && x[start] === y[start]) start++
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--
    endY--
  }
  x = x.slice(start, endX)
  y = y.slice(start, endY)
  if (x.length > y.length) [x, y] = [y, x]
  const m = x.length,
    blocks = Math.ceil(m / 32),
    last = (m - 1) & 31,
    ids = new Map<string, number>()
  if (!m) return y.length
  for (const c of x) if (!ids.has(c)) ids.set(c, ids.size)
  const peq = new Int32Array(ids.size * blocks),
    pv = new Int32Array(blocks).fill(-1),
    mv = new Int32Array(blocks)
  x.forEach((c, i) => {
    peq[ids.get(c)! * blocks + (i >> 5)] |= 1 << (i & 31)
  })
  let score = m
  for (const c of y) {
    const id = ids.get(c)
    // The first row of the matrix is 0,1,2,…, so every column enters the top block with +1.
    let hin = 1
    for (let k = 0; k < blocks; k++) {
      const p = pv[k],
        q = mv[k]
      let eq = id === undefined ? 0 : peq[id * blocks + k]
      const xv = eq | q
      if (hin < 0) eq |= 1
      const xh = ((((eq & p) + p) | 0) ^ p) | eq
      let ph = q | ~(xh | p),
        mh = p & xh
      // Rows below the pattern in the last block are padding; read the real last row.
      const row = k === blocks - 1 ? last : 31,
        hout = ((ph >>> row) & 1) - ((mh >>> row) & 1)
      ph = (ph << 1) | (hin > 0 ? 1 : 0)
      mh = (mh << 1) | (hin < 0 ? 1 : 0)
      pv[k] = mh | ~(xv | ph)
      mv[k] = ph & xv
      hin = hout
    }
    score += hin
  }
  return score
}
// Per mille of the longer text that changed, rounded up so any change counts.
// Without a prepared draft there is nothing to compare: the person wrote the reply.
export function draftEditPermille(prepared: string, saved: string): number | null {
  const before = prepared.replace(/\r\n/g, '\n'),
    after = saved.replace(/\r\n/g, '\n')
  if (!before.trim()) return null
  const distance = editDistance(before, after)
  return distance && Math.ceil((distance * 1000) / Math.max(Array.from(before).length, Array.from(after).length))
}
export function editBucket(permille: number): EditBucket {
  return permille === 0 ? 'unchanged' : permille <= SMALL_EDIT_MAX_PERMILLE ? 'small' : 'large'
}
