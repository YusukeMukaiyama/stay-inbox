// Design tokens for every surface: LINE cards, the rich menu artwork and the app.
// Concept 「静かな帳場」 (docs/managed-design-system.md): calm indigo and warm paper carry the
// brand, and color beyond them marks only what needs the owner (review, urgent).
// The app mirrors PALETTE as CSS variables in src/managed/browser/app.css; a test keeps them equal.
export const PALETTE = {
  ink: '#1B2235', // 墨: body text
  muted: '#5E677D', // 鼠: secondary text
  line: '#E5DED0', // 砂: hairlines
  lineStrong: '#CEC5B3',
  paper: '#F6F3ED', // page ground
  kinari: '#F5F0E6', // 生成り: reply drafts, the menu's main tile
  card: '#FFFFFF',
  brand: '#233A6B', // 藍: primary actions and ready replies
  brandHover: '#1A2D55',
  brandSoft: '#E9EDF5',
  brass: '#A97C40', // 真鍮: small accents on light grounds
  focus: '#3D5A9E',
  ok: '#2F6B55', // 常磐: healthy states
  okSoft: '#E4F0EA',
  review: '#9A5A12', // 琥珀: a reply that needs checking
  reviewSoft: '#FAF0DF',
  urgent: '#B4372A', // 朱: urgent inquiries and errors
  urgentSoft: '#FAE6E2',
} as const
// The rich menu sits on a night ground below the chat, like a lit front desk.
export const NIGHT = {
  ground: '#161E34', // 藍墨
  groundTop: '#1A2340',
  groundBottom: '#131A2E',
  tile: '#222C4A',
  track: '#3A4669',
  text: '#F5F0E6',
  mist: '#9EA8BF', // secondary text on night
  brass: '#D4B27A',
} as const
