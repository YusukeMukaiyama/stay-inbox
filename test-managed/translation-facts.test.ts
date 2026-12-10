import { describe, expect, it } from 'vitest'
import { compareFacts, denialCount, feeClass, numericFacts } from '../src/managed/translation-facts'

describe('numbers and times', () => {
  it.each([
    ['ヘアアイロンは1つございます。', 'ヘアアイロンが1台あります。'],
    ['ヘアアイロンは一つございます。', 'ヘアアイロンが1台あります。'],
    ['当日11:30以降、荷物を玄関でお預かりできます。', '当日の11時30分以降は荷物をお預かりします。'],
    ['チェックインは午後4時からです。', 'チェックインは16:00から可能です。'],
    ['チェックアウトは10:30までにお願いします。', '10:30の前にチェックアウトしてください。'],
    ['チェックインは10:30以降です。', 'チェックインは10:30の後です。'],
    ['チェックアウトは10時までにお願いします。', 'チェックアウトは午前10:00までにお願いします。'],
    ['料金は1,000円で、2名様までです。', '料金は１０００円です。2人まで。'],
    ['チェックインは12時からです。', 'チェックインは正午12時以降です。'],
  ])('reads the same fact in two wordings: %s', (a, b) => expect(compareFacts([a], [b])).toEqual([]))
  it.each([
    ['a time', 'チェックインは16時からです。', 'チェックインは15時からです。'],
    ['from and until', 'チェックインは16時からです。', 'チェックインは16時までです。'],
    ['after and before', '11:30以降は預けられます。', '11:30以前は預けられます。'],
    ['before and after, in other words', '10時の前にお願いします。', '10時の後にお願いします。'],
    ['two times swapped', '入室は16時から、退室は10時までです。', '入室は10時から、退室は16時までです。'],
    ['two times swapped, without a direction', '朝食は7時、夕食は19時です。', '朝食は19時、夕食は7時です。'],
    ['a count', '2名様までご利用いただけます。', '3名様までご利用いただけます。'],
    ['an amount', '料金は1,000円です。', '料金は10,000円です。'],
    ['a number added', 'ご利用いただけます。', '2名様までご利用いただけます。'],
    ['a number dropped', '2名様までご利用いただけます。', 'ご利用いただけます。'],
  ])('tells a changed %s apart', (_name, a, b) => {
    expect(compareFacts([a], [b])).toEqual([{ part: 0, kinds: ['time_or_number'] }])
  })
  it('keeps the order only of clock times that have no direction', () => {
    expect(numericFacts('16時から、2名まで、1,500円')).toEqual({ clock: [], pool: ['N1500', 'N2', 'T960:from'].sort() })
    expect(numericFacts('朝食は7時、夕食は19時です。')).toEqual({ clock: ['T420', 'T1140'], pool: [] })
    expect(numericFacts('午後3時30分')).toEqual({ clock: ['T930'], pool: [] })
    expect(numericFacts('3時間まで')).toEqual({ clock: [], pool: ['N3'] })
    expect(numericFacts('二十五名、三千円、一万円')).toEqual({ clock: [], pool: ['N10000', 'N25', 'N3000'].sort() })
  })
  it.each([
    [
      'clauses reordered',
      '追加のタオルは2枚まで、1枚500円でご用意できます。',
      '1枚につき500円で最大2枚の追加のタオルをご用意できます。',
    ],
    [
      'times reordered',
      'チェックインは16時から、チェックアウトは10時までです。',
      'チェックアウトは10時まで、チェックインは16時からです。',
    ],
    [
      'a per-unit 1 turned into "daily"',
      'コインパーキングは1日1,200円ほどです。',
      'コインパーキングは毎日およそ1,200円です。',
    ],
    ['a per-person 1 turned into "each"', '1人あたり500円です。', 'それぞれ500円です。'],
    [
      'a stray 時 after a colon time',
      'チェックアウトは10時までにお願いします。',
      'チェックアウトは午前10:00時までにお願いします。',
    ],
  ])('does not mistake %s for a change', (_name, a, b) => expect(compareFacts([a], [b])).toEqual([]))
  it.each([
    ['夜10時以降は静かにお願いします。', '午後10時以降は静かにしてください。'],
    ['夜の10時までです。', '22:00までです。'],
    ['朝8時に収集します。', '午前8時に収集します。'],
    ['夕方5時までにお越しください。', '17時までにお越しください。'],
    ['昼3時からです。', '午後3時からです。'],
    ['夜12時で終了します。', '午前0時で終了します。'],
    ['洗剤は1回分ずつ置いてあります。', '洗剤は使い切りの分量で置いてあります。'],
    ['バスタオルは1人2枚です。', 'バスタオルは各自2枚です。'],
    ['フェイスタオルは1人1枚です。', 'フェイスタオルは各自1枚です。'],
    ['ゴミ袋は1日3回まで交換できます。', 'ゴミ袋は毎日3回まで交換できます。'],
    ['お米は1人1日分をお出しします。', 'お米は一人あたり一日分です。'],
  ])('reads a time of day or a measure word the same: %s', (a, b) => expect(compareFacts([a], [b])).toEqual([]))
  it.each([
    ['night as morning', '夜10時以降は静かにお願いします。', '午前10時以降は静かにしてください。'],
    ['morning as afternoon', '朝8時に収集します。', '午後8時に収集します。'],
    ['two doses', '洗剤は2回分ずつ置いてあります。', '洗剤は使い切りの分量で置いてあります。'],
  ])('still tells %s apart', (_name, a, b) => {
    expect(compareFacts([a], [b])).toEqual([{ part: 0, kinds: ['time_or_number'] }])
  })
  it('does not compare the number 1, except as a limit, but compares every other number', () => {
    expect(compareFacts(['ヘアアイロンは1つございます。'], ['ヘアアイロンはございます。'])).toEqual([])
    expect(compareFacts(['エアコンは各部屋に1台ずつあります。'], ['各部屋に一台のエアコンがあります。'])).toEqual([])
    expect(compareFacts(['追加の袋は1枚30円です。'], ['追加の袋は1枚に30円です。'])).toEqual([])
    expect(compareFacts(['1人1日2枚までお使いいただけます。'], ['1人につき1日最大2つ使用できます。'])).toEqual([])
    expect(compareFacts(['ヘアアイロンは1つございます。'], ['ヘアアイロンは2つございます。'])).toHaveLength(1)
    expect(compareFacts(['1泊2日です。'], ['2泊3日です。'])).toHaveLength(1)
    expect(compareFacts(['1泊2日です。'], ['2日間です。'])).toEqual([])
  })
  it.each([
    ['駐車場は1台まで無料でご利用いただけます。', '駐車スペースを1台無料でお使いいただけます。'],
    ['最大1名様までです。', '1名様です。'],
  ])('does not compare a 1 that sets a limit: %s / %s', (a, b) => expect(compareFacts([a], [b])).toEqual([]))
  it.each([
    ['駐車場は2台まで無料です。', '駐車場は3台まで無料です。'],
    ['駐車場は2台まで無料です。', '駐車場は無料です。'],
    ['最大2名様までです。', '最大4名様までです。'],
  ])('compares a limit above 1: %s / %s', (a, b) => expect(compareFacts([a], [b])).toHaveLength(1))
})

describe('existence, permission and fee', () => {
  it.each([
    ['ヘアアイロンはございます。', 'ヘアアイロンがあります。'],
    ['ご利用いただけます。', '利用できます。'],
    ['ヘアアイロンはございません。', 'ヘアアイロンはありません。'],
    ['お使いいただけません。', '使用不可です。'],
    ['追加料金なしで入室できます。', '無料で入室できます。'],
    ['喫煙はご遠慮ください。', '喫煙は禁止です。'],
    ['提出がない場合は、ご案内できません。', 'もし提出されなければ、ご案内できなくなります。'],
    ['提出しなければなりません。', '提出してください。'],
    ['提出がない場合は、ご案内できません。', '未提出の場合は、ご案内できません。'],
    ['少ないですが、お使いいただけます。', 'わずかですが、お使いいただけます。'],
  ])('reads the same in two wordings: %s', (a, b) => expect(compareFacts([a], [b])).toEqual([]))
  it.each([
    ['yes to no', 'ヘアアイロンはございます。', 'ヘアアイロンはありません。'],
    ['allowed to not allowed', 'ご利用いただけます。', 'ご利用いただけません。'],
    ['allowed to prohibited', 'ご利用いただけます。', 'ご利用は禁止です。'],
    ['not allowed to allowed', 'お受けできません。', 'お受けできます。'],
    ['please do not', '玄関には置かないでください。', '玄関に置いてください。'],
    [
      'a negative condition turned positive',
      '提出がない場合は、ご案内できません。',
      '提出がある場合は、ご案内できません。',
    ],
  ])('tells %s apart', (_name, a, b) => {
    expect(compareFacts([a], [b])).toEqual([{ part: 0, kinds: ['denial'] }])
  })
  it('tells free and paid apart, and does not count "no extra charge" as a denial', () => {
    expect(compareFacts(['追加料金なしでご利用いただけます。'], ['別途料金でご利用いただけます。'])).toEqual([
      { part: 0, kinds: ['fee'] },
    ])
    expect(denialCount('追加料金はかかりません。')).toBe(0)
    expect(feeClass('追加料金はかかりません。')).toBe('free')
    expect(feeClass('有料です。')).toBe('paid')
    expect(feeClass('ご利用いただけます。')).toBe('')
  })
})

describe('sentences', () => {
  it('compares sentence by sentence, so a fact moved to another sentence is a difference', () => {
    const a = ['入室は16時からです。', '退室は10時までです。']
    expect(compareFacts(a, a)).toEqual([])
    expect(compareFacts(a, ['入室は16時からです。退室は10時までです。', ''])).toEqual([
      { part: 0, kinds: ['time_or_number'] },
      { part: 1, kinds: ['time_or_number'] },
    ])
  })
  it('cannot compare a different number of sentences', () => {
    expect(compareFacts(['a。', 'b。'], ['a。'])).toHaveLength(1)
    expect(compareFacts(['a。', 'b。'], ['a。'])[0].part).toBe(-1)
  })
})
