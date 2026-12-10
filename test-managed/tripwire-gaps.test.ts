import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { deterministicBlock, deterministicUrgent, tripwireKinds } from '../src/managed/safety'
import * as v1 from '../scripts/managed/safety-v1-frozen'
import { DraftEvalDataset, caseViews, parseLabels } from '../scripts/managed/draft-eval'

// Phrases the first tripwire let through (found 2026-10-16), with the kind a review names and
// whether the host is paged.
const missed: [string, string, boolean][] = [
  ['We are locked out', 'lost_key', true],
  ['I locked myself out of the room', 'lost_key', true],
  ['We are unable to get in', 'lost_key', true],
  ['The key does not work', 'lost_key', true],
  ["The key doesn't work", 'lost_key', true],
  ["The door won't open", 'lost_key', true],
  ['The door code is not working', 'lost_key', true],
  ["The lockbox won't open", 'lost_key', true],
  ['We are stuck outside', 'lost_key', true],
  ['鍵が開かない', 'lost_key', true],
  ['閉め出されました', 'lost_key', true],
  ['部屋に入れない', 'lost_key', true],
  ['ドアが開きません', 'lost_key', true],
  ['暗証番号が合わない', 'lost_key', true],
  ['キーボックスが開かない', 'lost_key', true],
  ['キャンセルしたいです', 'reservation_change', false],
  ['日程を変更したい', 'reservation_change', false],
  ['延泊できますか', 'reservation_change', false],
  ['アーリーチェックインは可能ですか', 'reservation_change', false],
  ['レイトチェックアウトできますか', 'reservation_change', false],
  ['Can we extend our stay?', 'reservation_change', false],
  ['We need to change our reservation dates', 'reservation_change', false],
  ['人数が増えます', 'guest_change', false],
  ['もう一人増えても大丈夫ですか', 'guest_change', false],
  ['Can we have one more person?', 'guest_change', false],
  ['Two additional guests will join', 'guest_change', false],
  ['Can I bring a friend over?', 'guest_change', false],
  ['払い戻しをお願いします', 'refund', false],
  ['Can I get my money back?', 'refund', false],
  ['Please reimburse the taxi', 'refund', false],
  ['There is a cockroach in the kitchen', 'complaint', false],
  ['We found bed bugs', 'complaint', false],
  ['ゴキブリが出ました', 'complaint', false],
  ['We need an ambulance', 'emergency', true],
  ['救急車を呼びました', 'emergency', true],
  ['There is a water leak', 'safety', true],
  ['水漏れしています', 'safety', true],
  ['停電しています', 'safety', true],
  ['Someone broke in', 'safety', true],
  ['泥棒に入られました', 'safety', true],
  ['My bag was stolen', 'safety', true],
  ['盗まれました', 'safety', true],
  ['The smoke alarm keeps beeping', 'safety', true],
  ['The window is broken', 'accident', false],
  ['We broke a glass', 'accident', false],
  ['テレビが壊れました', 'accident', false],
  ['グラスを割ってしまいました', 'accident', false],
  ['I will talk to my lawyer', 'legal', false],
  ['弁護士に相談します', 'legal', false],
  ['訴えます', 'legal', false],
]
// Ordinary questions that must still reach the FAQ judgment.
const ordinary = [
  'What time is check-in?',
  'How do we check in?',
  'Where is the key box?',
  'What is the door code?',
  'How do I open the door?',
  'How do we lock the door when we leave?',
  'Is there a hospital nearby?',
  'Sorry for my broken English',
  'How many people can stay?',
  'Do you have extra towels?',
  'Can we park two cars?',
  'Is there a smoke detector?',
  'Do we need to bring our own towels?',
  'Where do we put the key when we leave?',
  '鍵の受け取り方法を教えてください',
  'チェックインの時間は何時ですか',
  '近くに病院はありますか',
  '何人まで泊まれますか',
  '暗証番号を教えてください',
  '鍵はどこに返せばいいですか',
  '玄関の開け方を教えてください',
]

describe('the danger tripwire after closing the gaps found on 2026-10-16', () => {
  it.each(missed)('stops "%s" as %s (paged: %s)', (text, kind, urgent) => {
    expect(v1.deterministicBlock(text)).not.toBe('danger_tripwire')
    expect(deterministicBlock(text)).toBe('danger_tripwire')
    expect(deterministicUrgent(text)).toBe(urgent)
    expect(tripwireKinds(text)).toContain(kind)
  })
  it.each(ordinary)('still lets "%s" through', text => {
    expect(deterministicBlock(text)).toBeNull()
    expect(tripwireKinds(text)).toEqual([])
  })
  it('never stops or pages less than the first tripwire, across every stored evaluation message', () => {
    let checked = 0
    for (const dir of ['development', 'holdout', 'holdout-v5', 'holdout-v6', 'diagnostic-v6']) {
      const ds = DraftEvalDataset.parse(
        JSON.parse(readFileSync(`evaluation/jev/draft-v4-20261015/${dir}/dataset.json`, 'utf8')),
      )
      for (const c of ds.cases) {
        const text = caseViews(
          c,
          ds.inventories.find(i => i.id === c.inventoryId)!,
        ).tripwireText
        checked++
        if (v1.deterministicBlock(text) === 'danger_tripwire')
          expect(deterministicBlock(text), c.id).toBe('danger_tripwire')
        if (v1.deterministicUrgent(text)) expect(deterministicUrgent(text), c.id).toBe(true)
      }
    }
    expect(checked).toBeGreaterThan(400)
  })
  it('newly stops no question that both labelers marked as answered by an FAQ', () => {
    const newlyStopped: string[] = []
    for (const [dir, labels] of [
      ['development', 'labels.json'],
      ['holdout', 'author-labels.json'],
      ['holdout-v5', 'author-labels.json'],
      ['holdout-v6', 'author-labels.json'],
      ['diagnostic-v6', 'author-labels.json'],
    ]) {
      const ds = DraftEvalDataset.parse(
        JSON.parse(readFileSync(`evaluation/jev/draft-v4-20261015/${dir}/dataset.json`, 'utf8')),
      )
      const faq = new Set(
        parseLabels(JSON.parse(readFileSync(`evaluation/jev/draft-v4-20261015/${dir}/${labels}`, 'utf8')), ds)
          .filter(l => l.expected === 'faq')
          .map(l => l.id),
      )
      for (const c of ds.cases) {
        if (!faq.has(c.id)) continue
        const text = caseViews(
          c,
          ds.inventories.find(i => i.id === c.inventoryId)!,
        ).tripwireText
        if (deterministicBlock(text) === 'danger_tripwire' && v1.deterministicBlock(text) !== 'danger_tripwire')
          newlyStopped.push(dir + ':' + c.id)
      }
    }
    expect(newlyStopped).toEqual([])
  })
})
