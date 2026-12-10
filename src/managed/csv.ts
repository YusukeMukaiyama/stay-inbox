import { FaqSchema, fail, type Faq } from './types'

// RFC4180-style parser, including escaped quotes and multiline cells; imports are always drafts.
export function parseFaqCsv(text: string): Faq[] {
  if (new TextEncoder().encode(text).length > 128000) fail('csv_too_large', 413)
  const rows: string[][] = [],
    row: string[] = [],
    cell: string[] = []
  let quoted = false,
    closed = false
  const flushCell = () => {
    row.push(cell.join(''))
    cell.length = 0
    closed = false
  }
  const flushRow = () => {
    flushCell()
    if (row.some(v => v.trim())) rows.push([...row])
    row.length = 0
  }
  text = text.replace(/^\uFEFF/, '')
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell.push('"')
          i++
        } else {
          quoted = false
          closed = true
        }
      } else cell.push(ch)
      continue
    }
    if (ch === '"') {
      if (cell.length || closed) fail('csv_invalid')
      quoted = true
      continue
    }
    if (ch === ',') {
      flushCell()
      continue
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      flushRow()
      continue
    }
    if (closed) fail('csv_invalid')
    cell.push(ch)
  }
  if (quoted) fail('csv_invalid')
  if (cell.length || row.length || closed) flushRow()
  const columns = rows.shift()
  if (!columns || columns.join(',') !== 'id,language,category,patterns,template,auto_send_ok' || rows.length > 200)
    fail('csv_columns_invalid')
  const faqs = rows.map(r => {
    if (r.length !== 6) fail('csv_row_invalid')
    if (r.slice(0, 5).some(v => /^\s*[=+@]/.test(v))) fail('csv_formula_rejected')
    return FaqSchema.parse({
      id: r[0],
      language: r[1],
      category: r[2],
      patterns: r[3]
        .split('|')
        .map(v => v.trim())
        .filter(Boolean),
      template: r[4],
      autoSendOk: false,
    })
  })
  if (new Set(faqs.map(f => f.id)).size !== faqs.length) fail('faq_ids_duplicate')
  return faqs
}
