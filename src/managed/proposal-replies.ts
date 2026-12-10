import type { z } from 'zod'
import { PendingTopic } from './types'
export type ProposalTopic = z.infer<typeof PendingTopic>
export type ProposalV2Topic = Exclude<ProposalTopic, 'bed_joining'>
export type Proposal = { ja: string; en: string; checks: string[]; reply: { ja: string; en: string }; pattern?: RegExp }
// Suggestions concern what to check or consider; they never assert an unknown
// facility, availability, fee, permission, completion, route or repair time.
export const PROPOSALS: Record<ProposalV2Topic, Proposal> = {
  luggage_storage: {
    ja: 'チェックイン前の荷物預かり',
    en: 'luggage storage',
    pattern: /荷物|お荷物|スーツケース|luggage|suitcases?|bags?\b/i,
    checks: [
      '荷物預かりの希望時間・清掃状況・置き場所を確認',
      '荷物だけの預かりと早期入室の可否を分けて判断',
      '難しければ駅周辺などの荷物預かり施設を候補として確認',
    ],
    reply: {
      ja: 'チェックイン前のお荷物預かりについて、当日の準備状況と置き場所を確認します。お荷物だけのお預かりと早めのご入室は分けて確認し、可能な方法をご案内します。お預かりが難しい場合は、近隣の荷物預かり施設も候補として確認します。',
      en: 'I will check the preparation schedule and a suitable place for your luggage. Luggage drop-off and early access to the accommodation need separate confirmation. If storage is not possible, I will also check nearby luggage-storage options.',
    },
  },
  early_checkin: {
    ja: '早期チェックイン',
    en: 'early check-in',
    pattern:
      /earl(?:y|ier).{0,25}check.?in|check.?in.{0,25}earl(?:y|ier)|(?:早め|もっと早|早い).{0,15}(?:チェックイン|入室)|アーリー\s*チェック\s*イン|早期.{0,8}(?:入室|チェックイン)/i,
    checks: [
      '早期入室の希望時間・当日の清掃と準備状況を確認',
      '入室できない場合の荷物預かりを別に確認',
      '可否・時刻・追加料金は確認できるまで約束しない',
    ],
    reply: {
      ja: 'ご希望の早いチェックインについて、当日の清掃と準備状況を確認します。早めのご入室が難しい場合は、お荷物だけを先にお預かりできるかも別に確認し、可能な対応をご案内します。',
      en: 'I will check the cleaning and preparation schedule for earlier check-in. If early access is not possible, I will separately check whether luggage drop-off could be an option and let you know what can be arranged.',
    },
  },
  late_checkout: {
    ja: 'レイトチェックアウト',
    en: 'late checkout',
    pattern:
      /late.{0,20}check.?out|check.?out.{0,20}late|レイト\s*チェック\s*アウト|(?:退室|チェックアウト).{0,10}(?:遅|延長)/i,
    checks: ['退室延長の希望時間と次の清掃・予約を確認', '延長できない場合の退室後の荷物預かりを検討'],
    reply: {
      ja: 'チェックアウトの延長について、次の予約と清掃の予定を確認します。延長が難しい場合は、退室後のお荷物預かりが可能かも確認し、対応できる方法をご案内します。',
      en: 'I will check the next booking and cleaning schedule for a later checkout. If an extension is not possible, I will also check whether luggage storage after checkout could be an option.',
    },
  },
  booking_change: {
    ja: '予約・日時の変更',
    en: 'booking changes',
    pattern:
      /cancel|reschedul|予約.{0,10}変更|キャンセル|延泊|(?:日程|日付|日にち).{0,10}変更|extend.{0,15}(?:stay|booking)|change.{0,20}(?:booking|reservation|dates?)/i,
    checks: ['予約内容・希望日程と変更またはキャンセル条件を確認', 'Airbnb上の手続き・金額を確認してから案内'],
    reply: {
      ja: '予約の変更・キャンセルについて、Airbnb上の予約内容と適用条件を確認します。ご希望に沿う方法があるかと、必要な手続き・金額を確認してご案内します。',
      en: 'I will review the booking and the applicable change or cancellation conditions on Airbnb. I will check what options fit your request and confirm any required steps or charges before advising you.',
    },
  },
  refund: {
    ja: '返金・補償',
    en: 'a refund or compensation',
    pattern: /refund|compensat|返金|払い戻|money\s+back|reimburs/i,
    checks: ['返金・補償の可否と適用条件を判断', '対象の予約・金額・Airbnb上の手続きを確認'],
    reply: {
      ja: '返金・補償のご希望について、予約内容と適用条件を確認します。対応の可否と、必要な手続き・対象金額を確認したうえでご案内します。',
      en: 'I will review your refund or compensation request against the booking and applicable conditions. I will confirm whether it can be offered, the relevant amount and any required steps before advising you.',
    },
  },
  guest_change: {
    ja: '宿泊人数・来訪者',
    en: 'the guest count or visitors',
    pattern:
      /extra guest|more guests|additional.{0,15}(?:guest|people)|(?:one|two|three|1|2|3) more (?:guest|person|people)|人数|ゲスト.{0,18}追加|もう.{0,6}(?:人|名)|来訪|訪問者|visitor|bring.{0,15}friend/i,
    checks: ['追加後の人数・定員・料金・予約変更の内容を確認', '必要な本人確認・Airbnb上の手続きも確認'],
    reply: {
      ja: '宿泊人数・来訪者の変更について、予約内容と受け入れ可能な人数を確認します。人数変更に必要なAirbnb上の手続きや追加料金・提出情報も確認してご案内します。',
      en: 'I will check the booking and permitted guest count for this change. I will also confirm any Airbnb booking-change steps, additional charges and required guest information before advising you.',
    },
  },
  cot_linen: {
    ja: 'ベビーベッド用リネン',
    en: 'cot linen',
    pattern:
      /(?:cot|crib|baby.?bed).{0,50}(?:sheet|linen|protector)|ベビーベッド.{0,45}(?:シーツ|リネン|プロテクター)|マットレスプロテクター/i,
    checks: ['ベビーベッド用リネン・予備の在庫と設置場所を確認', 'ゲストの持参が必要かまで回答する'],
    reply: {
      ja: 'ベビーベッド用のシーツ・マットレスプロテクターと予備の用意を確認します。こちらで用意できるものと、ご持参が必要なものを分けてご案内します。',
      en: 'I will check the cot sheets, mattress protector and spare linen. I will clarify which items we can provide and whether you need to bring anything.',
    },
  },
  hair_dryer: {
    ja: 'ヘアドライヤー',
    en: 'a hairdryer',
    pattern: /hair\s*dryer|ヘアドライヤー|電風筒|吹風機/i,
    checks: ['ヘアドライヤーの在庫・動作・設置場所を確認', '衣類乾燥機や浴室乾燥機と混同しない'],
    reply: {
      ja: 'ヘアドライヤーのご用意と現在の設置場所を確認します。利用できるかと、どこに置いてあるかを併せてご案内します。',
      en: 'I will check whether a hairdryer is currently available and where it is kept, and confirm both details for you.',
    },
  },
  bathroom_photo: {
    ja: '浴室全体の写真',
    en: 'bathroom photos',
    pattern:
      /(?:bath|shower).{0,60}(?:photo|picture)|(?:photo|picture).{0,60}(?:bath|shower)|(?:お風呂|浴室|風呂場).{0,35}写真|写真.{0,35}(?:お風呂|浴室|風呂場)/i,
    checks: ['浴室全体が分かる現在のリスティング写真を確認', '不足なら写真追加などAirbnb内で見られる方法を検討'],
    reply: {
      ja: '浴室全体が分かる写真を確認し、Airbnb上でご覧いただける場所をご案内します。該当する写真がない場合は、追加できる写真があるかを確認します。',
      en: 'I will check the current photos and let you know where to view a full picture of the bathroom on Airbnb. If it is not shown, I will check whether a suitable photo can be added.',
    },
  },
  floor: {
    ja: '客室の階数・階段',
    en: 'the room floor and stairs',
    pattern: /何階|(?:what|which) floor|floor (?:is|are).{0,20}(?:room|accommodation)/i,
    checks: ['客室階と玄関からの階段の経路を確認', 'エレベーターの有無から階数を推測しない'],
    reply: {
      ja: 'お部屋の階数と、玄関からお部屋までの階段の経路を確認します。ご到着前に移動のイメージが分かるよう、必要な情報をまとめてご案内します。',
      en: 'I will check which floor the rooms are on and the stair route from the entrance, so you have the information needed to plan your arrival.',
    },
  },
  luggage_help: {
    ja: '荷物の運搬',
    en: 'help carrying luggage',
    pattern:
      /(?:carry|help|assist).{0,40}(?:luggage|suitcases?|bags?)|(?:荷物|お荷物).{0,20}(?:運ん|運ぶ|運搬)|搬行李/i,
    checks: ['荷物運搬に対応できる人員・到着時刻を確認', '荷物を運べると確認前に約束しない'],
    reply: {
      ja: 'お荷物の運搬をお手伝いできるか、到着時刻と対応できる人員を確認します。対応できる範囲と、階段での移動について事前にご案内します。',
      en: 'I will check whether someone can assist with your luggage at your arrival time. I will confirm the help available and the stair access before your arrival.',
    },
  },
  walking_route: {
    ja: '徒歩での距離・道順',
    en: 'walking distance and route',
    pattern: /徒歩|how far|walking distance|distance.{0,40}walk/i,
    checks: ['目的地までの徒歩距離・所要時間を確認', '必要なら公共交通のルートも比較して提案'],
    reply: {
      ja: '目的地までの徒歩距離と所要時間を確認します。徒歩だとご負担になる場合に備え、公共交通機関を使う行き方も併せて確認してご案内します。',
      en: 'I will check the walking distance and time to your destination. I will also check a public-transport option in case walking would be inconvenient.',
    },
  },
  shop_hours: {
    ja: '近隣店舗の営業時間',
    en: 'nearby shop hours',
    pattern: /(?:shop|store|business|店舗|お店|商店).{0,45}(?:open|close|hours|何時|営業)|(?:営業時間|opening hours)/i,
    checks: ['どの店舗かと現在の営業時間を確認', '宿の静穏時間を店舗の閉店時刻として使わない'],
    reply: {
      ja: 'お問い合わせの店舗と現在の営業時間を確認します。曜日や当日の営業情報も確認し、ご利用の予定に合わせてご案内します。',
      en: 'I will confirm which shop you mean and its current opening hours, including the relevant day, so you can plan your visit.',
    },
  },
  identity_submission: {
    ja: '本人確認情報の提出',
    en: 'guest information submission',
    pattern: /passport|パスポート|身分証|本人確認|护照/i,
    checks: ['予約人数・提出状況・案内済みの提出方法を確認', '個人書類の新しい送信先や提出方法を推測しない'],
    reply: {
      ja: 'ご宿泊者情報の提出について、対象人数とすでにご案内した提出方法を確認します。予約内容に合う方法と、追加で必要な情報があるかを整理してご案内します。',
      en: 'I will check the guest count, submission status and the method already provided for guest information. I will confirm the appropriate steps and whether any further information is needed.',
    },
  },
  link_access: {
    ja: '案内リンクの閲覧',
    en: 'opening a guide link',
    pattern:
      /リンク.{0,18}(?:開け|開か|見られ|使え)|(?:link|url).{0,30}(?:open|work|access)|(?:cannot|can't).{0,20}(?:link|url)|链接.*打不开/i,
    checks: ['対象リンクと表示状況を確認', '指定済みの正しいリンクの再案内や別の閲覧方法を検討'],
    reply: {
      ja: '開けないリンクと表示状況を確認します。すでにご案内しているリンクが正しいかを確認し、再案内や別の閲覧方法が取れるかをご案内します。',
      en: 'I will check the link and the issue opening it. I will verify the link already provided and check whether resending it or another viewing method can help.',
    },
  },
  forgotten_item: {
    ja: '忘れ物の対応',
    en: 'a left-behind item',
    pattern: /忘れ物|処分|dispose|left.{0,25}(?:shoes|item|belonging)|丢掉|帮忙处理/i,
    checks: ['対象の忘れ物と持ち主の依頼内容を確認', '処分・発送などの実行前に対象と対応可否を確認'],
    reply: {
      ja: 'お忘れ物の対象とご希望の対応を確認します。スタッフが確認でき次第、対応可能な方法をご案内します。実施後には対応の結果もお知らせします。',
      en: 'I will confirm the item and your requested action with our staff, then let you know what can be done. I will also confirm the outcome after any action is completed.',
    },
  },
  waste_collection: {
    ja: 'ゴミの回収・捨て方',
    en: 'rubbish collection and disposal',
    pattern: /(?:ゴミ|ごみ|garbage|rubbish|trash).{0,30}(?:回収|collect)|(?:collect).{0,30}(?:garbage|rubbish|trash)/i,
    checks: ['通常時の回収の有無と満杯時の捨て方を分けて確認', '分別・置き場所・回収方法を確認して案内'],
    reply: {
      ja: 'ゴミの回収について、通常時の回収方法とゴミ箱がいっぱいになった場合の捨て方を分けて確認します。分別・置き場所・回収の担当について、確認できた内容をまとめてご案内します。',
      en: 'I will distinguish the usual collection arrangements from what to do when the bins are full. I will confirm sorting, where rubbish should be placed and who collects it, then explain the arrangements.',
    },
  },
  complaint: {
    ja: 'ご滞在中の困りごと',
    en: 'an issue during your stay',
    pattern: /complain|dirty|unclean|苦情|清掃不備|cockroach|bed\s*bugs?|ゴキブリ|虫が(?:出|い)/i,
    checks: ['困りごとの状況と必要な対応を確認', '対応できる方法を検討し、未確認の原因・完了時刻を約束しない'],
    reply: {
      ja: 'ご不便をおかけして申し訳ありません。状況を確認し、対応できる方法を検討します。確認できた内容と次の対応をご案内します。',
      en: 'I am sorry for the inconvenience. I will check the situation and what assistance can be arranged, then explain the next steps.',
    },
  },
  wifi: {
    ja: 'Wi-Fiの確認',
    en: 'Wi-Fi',
    pattern: /wi[\s-]?fi|internet|wireless|インターネット|ワイファイ|無線/i,
    checks: [
      '接続情報の質問か通信障害かを区別',
      '障害ならWi-Fi接続状況と他端末でも同じかを確認',
      '機器の初期化・電源操作や復旧時刻を推測で案内しない',
    ],
    reply: {
      ja: 'Wi-Fiについて、接続情報の確認か通信の不具合かを確認します。不具合の場合は、Wi-Fi自体に接続できるか、ほかの端末でも同じ状態かを確認したうえで、必要な対応をご案内します。',
      en: 'I will check whether you need connection details or help with a connection problem. For a problem, I will check whether Wi-Fi connects and whether another device has the same issue, then advise on the next steps.',
    },
  },
  parking: {
    ja: '駐車場の利用',
    en: 'parking',
    pattern: /park(?:ing)?|car\s*park|駐車|パーキング/i,
    checks: ['この物件の駐車可否・車種や寸法の条件を確認', '利用できない場合は近隣の有料駐車場を候補として確認'],
    reply: {
      ja: 'この物件の駐車方法と利用条件を確認します。お車に合うスペースを利用できない場合は、近隣の有料駐車場も候補として確認します。',
      en: 'I will check the parking arrangements and vehicle restrictions for this property. If a suitable space is unavailable, I will also check nearby paid-parking options.',
    },
  },
  amenities: {
    ja: '設備・備品',
    en: 'amenities or equipment',
    pattern:
      /amenit|equipment|linen|towel|bed|washer|dryer|netflix|設備|備品|リネン|タオル|ベッド|洗濯|乾燥|ネットフリックス/i,
    checks: ['必要な設備・備品の在庫と利用方法を確認', '用意できない場合の持参の必要性や代替方法を検討'],
    reply: {
      ja: '設備・備品の有無と利用方法を確認します。ご用意できるものと、持参など別の準備が必要なものを分けてご案内します。',
      en: 'I will check the availability and use of the requested equipment. I will clarify what we can provide and whether you need to bring anything or consider an alternative.',
    },
  },
  directions: {
    ja: '道順・アクセス',
    en: 'directions or access',
    pattern: /direction|address|station|airport|transport|道順|アクセス|住所|空港|駅/i,
    checks: ['目的地と出発地点に合う交通・道順を確認', '未確認の所要時間・料金・営業情報は作らない'],
    reply: {
      ja: '目的地までの道順と交通手段を確認します。移動のしやすさも含めて候補を整理し、確認できた所要時間や利用方法をご案内します。',
      en: 'I will check the route and transport options for your destination, then explain the practical options and any confirmed travel times or arrangements.',
    },
  },
  house_rules: {
    ja: 'ハウスルール',
    en: 'house rules',
    pattern: /rule|rubbish|garbage|trash|smok|ハウスルール|ごみ|ゴミ|喫煙|分別/i,
    checks: ['この物件に適用するルールと質問の条件を確認', '例外の許可は確認できるまで約束しない'],
    reply: {
      ja: 'この物件のルールと、ご質問の条件に合う利用方法を確認します。通常のご案内と個別の判断が必要な点を分けてお知らせします。',
      en: 'I will check the house rules and how they apply to your question, distinguishing the standard arrangements from anything requiring an individual decision.',
    },
  },
  checkin: {
    ja: 'チェックイン',
    en: 'check-in',
    pattern: /check[\s-]?in|チェックイン/i,
    checks: ['通常のチェックイン時刻・手順と予約内容を確認'],
    reply: {
      ja: 'チェックインの時刻・手順と予約内容を確認し、ご到着に必要な案内をまとめてお知らせします。',
      en: 'I will check the standard check-in time, instructions and booking details, then provide the information needed for your arrival.',
    },
  },
  checkout: {
    ja: 'チェックアウト',
    en: 'checkout',
    pattern: /check[\s-]?out|チェックアウト/i,
    checks: ['通常のチェックアウト時刻・手順を確認'],
    reply: {
      ja: 'チェックアウトの時刻・手順を確認し、ご出発前に必要な案内をまとめてお知らせします。',
      en: 'I will check the checkout time and procedure, then provide the information needed before you leave.',
    },
  },
  drifting_event: {
    ja: 'ドリフトイベントの候補',
    en: 'drifting events',
    pattern: /ドリフト|drift(?:ing)?(?: event| competition| show)/i,
    checks: ['滞在日と観戦・運転体験のどちらを希望するか確認', '公式の開催日・会場・参加条件・交通を確認'],
    reply: {
      ja: 'ドリフトイベントは、観戦をご希望か運転体験をご希望かで候補が変わります。ご滞在日程に合う公開イベントとアクセスを確認し、参加条件も併せてご案内します。',
      en: 'For drifting events, the options depend on whether you want to watch or take part in a driving experience. I will check published events during your stay, access and participation requirements.',
    },
  },
  volleyball: {
    ja: 'バレーボールの参加候補',
    en: 'social volleyball',
    pattern: /バレーボール|volleyball/i,
    checks: ['希望日・経験レベル・一般参加や単発参加の可否を確認', '開催場所・申込方法・持ち物・利用条件を確認'],
    reply: {
      ja: 'バレーボールは、一般の方が単発で参加できる交流会やスポーツ施設の公開利用を候補に確認します。ご希望の日と経験レベルに合うか、申込方法や持ち物も含めてご案内します。',
      en: 'For volleyball, I will look into social sessions open to visitors or public sports-facility sessions. I will check suitable dates and experience levels, registration and any equipment you would need.',
    },
  },
  art_gallery: {
    ja: '美術館・ギャラリーの候補',
    en: 'art museums and galleries',
    pattern: /美術館|アートギャラリー|art galler|art museum/i,
    checks: ['興味のある美術分野と滞在日に合う展示を確認', '開館日・企画展・アクセスを確認'],
    reply: {
      ja: '美術館・ギャラリーは、ご興味に合わせて常設展示と期間限定の展示を候補に確認します。滞在中の開館日や交通も比較してご案内します。',
      en: 'For art, I will compare permanent collections and temporary gallery exhibitions with your interests, and check opening days and transport during your stay.',
    },
  },
  cinema: {
    ja: '映画館の候補',
    en: 'cinemas',
    pattern: /映画館|cinema|movie theat(?:er|re)/i,
    checks: ['希望の作品・上映言語・字幕と上映日を確認', '雨の日の屋内プランとして使えるか確認'],
    reply: {
      ja: '映画館は、ご希望の作品や言語・字幕に合う上映を確認します。雨の日にも利用しやすい屋内の候補として、上映時間と行き方を調べてご案内します。',
      en: 'For cinemas, I will check films, screening language and subtitles that suit you. This could be an indoor option for a rainy day; I will check showtimes and directions.',
    },
  },
  botanical_garden: {
    ja: '植物園の候補',
    en: 'botanical gardens',
    pattern: /植物園|botani(?:c|cal) garden/i,
    checks: ['営業日・季節の見どころ・天候・アクセスを確認', '天候が悪い場合は屋内展示の候補と比較'],
    reply: {
      ja: '植物園は、季節の見どころと滞在中の開園日を確認します。天候の良い日の屋外プランとして、移動時間も含めて候補を比較し、悪天候なら屋内展示などの代替も確認します。',
      en: 'For botanical gardens, I will check seasonal highlights and opening days. I will compare access for an outdoor day in good weather, with indoor exhibits as an alternative if the weather is poor.',
    },
  },
  other: {
    ja: 'お問い合わせへの対応',
    en: 'your inquiry',
    checks: [
      '元の会話・画像から確認対象を特定し、不明ならゲストに対象を聞く',
      '確認できた内容・必要な追加確認・対応候補を分けて案内',
    ],
    reply: {
      ja: '確認をご希望の対象や内容を、もう少し詳しく教えていただけますか。これまでのご案内と照合し、確認できた内容と対応の選択肢を整理してご案内します。',
      en: 'Could you clarify which item or information you would like me to check? I will compare it with our earlier messages and explain the confirmed details and available next steps.',
    },
  },
}
