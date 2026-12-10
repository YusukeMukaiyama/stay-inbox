// Explicit changes only. A party-size report alone does not establish a change
// from the actual reservation. This signal only requests human comparison.
const COUNT = '(?:\\d{1,2}|one|two|three|four|five|six|seven|eight|一|二|三|四|五|六|七|八|九|十)'
export const EXPLICIT_GUEST_CHANGE = new RegExp(
  [
    'extra guest|more guests|人数.{0,10}変更|人数.{0,10}(?:増|減|追加)|もう(?:一人|1人|ひとり)|(?:一人|1人|ひとり|二人|2人|ふたり).{0,4}(?:増え|追加)|追加の?(?:宿泊者|ゲスト)|additional\\s+(?:guests?|people|persons?|adults?|children|kids)|\\b(?:one|two|three|an?)\\s+more\\s+(?:person|people|guests?|adults?)\\b|bring\\s+(?:a\\s+|my\\s+|our\\s+)?(?:friend|friends|visitor|visitors)\\b',
    `(?:人数|宿泊者|ゲスト).{0,16}(?:変更|増え|減り|減っ|追加)`,
    `${COUNT}\\s*(?:名|人)から\\s*${COUNT}\\s*(?:名|人)(?:に|へ)`,
    `\\b(?:change|changed|changing|increase|increased|reduce|reduced)\\s+(?:(?:our|my|the)\\s+)?(?:guest (?:count|number)|party size|group size|number of (?:guests|people|adults|children))\\b`,
    `\\b(?:guest (?:count|number)|party size|group size|number of (?:guests|people|adults|children))\\s+(?:(?:has|have|was|is|will be)\\s+)?(?:changed|increased|reduced)\\b`,
    `(?:from\\s+${COUNT}\\s+(?:guests?|people|persons?|adults?)\\s+to\\s+${COUNT}\\b)`,
    `(?:additional|more|fewer)\\s+(?:guests?|people|persons?|adults?|children)`,
    `${COUNT}\\s+more\\s+(?:guests?|people|persons?|adults?|children)`,
  ].join('|'),
  'iu',
)
export function explicitGuestChange(text: string): boolean {
  return EXPLICIT_GUEST_CHANGE.test(text.normalize('NFKC'))
}
