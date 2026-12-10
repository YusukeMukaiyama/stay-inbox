// A gap the host fills in before a reference reply is usable, e.g. 【ございます／ございません】 or 【時刻】.
// A fact with no source in the property's current rules or this conversation's host turns is never written
// into a reference reply; its place becomes a blank. Kept apart from the model code so the LINE card can use it.
const BLANK = /【[^【】\n]{0,40}】/
export const hasBlank = (s: string) => BLANK.test(s)
