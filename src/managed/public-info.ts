// Public information only: never interpolate settings, identities or stored data.
const contact = '<a href="mailto:contact@example.com">contact@example.com</a>'
const page = (title: string, body: string) => `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title} · Stay Inbox</title><link rel="stylesheet" href="/app.css"></head><body><header class="topbar"><a class="brand" href="/about">Stay Inbox</a></header><main class="public-info"><article><h1>${title}</h1>${body}</article><nav aria-label="公開情報"><a href="/about">サービスについて</a><a href="/privacy">プライバシーポリシー</a><a href="/">アプリを開く</a></nav></main></body></html>`

export const ABOUT = page(
  '民泊の問い合わせを、二人で漏れなく対応する',
  `<p>Stay Inbox（Google認可画面のアプリ名：Managed Mail Pilot）は、招待された民泊運営者・共同ホスト向けの問い合わせ・返信支援アプリです。</p>
<p>本人が接続を許可したGmailのAirbnb通知を整理し、物件情報とFAQから返信案を用意します。LINE通知と担当・確認作業の共有で、必要な返信や手配を把握できます。</p>
<p>現在は限定利用・読み取り専用です。ゲストへの送信は行わず、返信はホスト本人がAirbnbで行います。Googleの認可設定の公開状態にかかわらず、アプリは招待・許可されたアカウントだけが利用できます。</p>
<p>Gmail読取権限、外部AIでの処理、保存・削除については<a href="/privacy">プライバシーポリシー</a>をご確認ください。</p>
<p>提供者：Stay Inbox 運営者<br>お問い合わせ：${contact}</p>`,
)

export const PRIVACY = page(
  'プライバシーポリシー',
  `<p>適用日：2026年10月30日<br>提供者：Stay Inbox 運営者<br>連絡先：${contact}</p>
<p>本ポリシーは、招待制のStay Inbox（Google認可画面のアプリ名：Managed Mail Pilot）における情報の取扱いを説明します。</p>
<h2>取得する情報と利用目的</h2>
<p>Googleログインの識別情報・メールアドレス、OAuthの接続情報、対象メールの識別情報・ヘッダー・本文・会話、物件情報・FAQ、通知先、組織内の権限、対応・操作・使用数の記録を扱います。これらを本人確認、対象通知の整理、返信案の用意、共同対応、通知、利用状況表示、不正利用防止、障害対応に使用します。Googleのパスワードは取得・保存しません。</p>
<h2>Googleのアクセス許可</h2>
<p>現在のGmail接続は読み取り専用で、ゲストへのメール送信は停止しています。アプリは設定された期間・上限の対象通知を処理しますが、Google側の読取権限自体をAirbnb通知だけに限定することはできません。添付ファイルは保存しません。物件情報をSheetsから取り込む場合はシートの読取権限を別途求めます。運営者用UAT記録は本人が許可した専用ファイルへのアクセスを使用します。</p>
<h2>外部サービスとAI処理</h2>
<p>Googleは認証・Gmail・Pub/Subおよび本人が許可したSheets連携、Cloudflareはアプリ実行・暗号化保存・処理、TypeSafe/Jevは質問分類・FAQ照合等、LINEは通知配信に使用します。登録された運営担当者へのメール通知にも必要な情報を使用します。</p>
<p>連携したホストのLINEには、確認できたゲスト発言の原文・日本語訳と、返信案の日本語・ゲスト言語の文面を表示します。翻訳や参考案の準備には既存のCloudflare Workers AIも使用し、秘密値等を置換して処理します。原文が日本語の場合は同じ内容を翻訳として重ねません。</p>
<p>配信監査が有効な場合、ゲストのチャットとLINEへ送信する内容を暗号化して記録し、配信の成功・失敗・結果不明を、当該組織へのアクセス権限を持つ指定の確認済み運営者メールへ報告します。本文の記録は通常30日、本文を含まない配信履歴は180日保持します。メールボックスに届いた報告メールは受信者が管理します。</p>
<p>AIへは対象本文・物件FAQなどの必要な情報を送り、メールアドレス・電話番号・URL・一部の氏名や認証情報を削減します。ただし、自由文の完全匿名化は保証しません。Googleの認可トークンやパスワードをAIへ渡しません。</p>
<p>TypeSafeは顧客の入力・応答をJevの学習に使わないと<a href="https://help.typesafe.ai/articles/5974925716-how-is-submitted-data-used-or-retained">案内しています</a>。利用量計算・不正利用防止等の処理や保存は、同社の契約・法令・適用される保持条件に従います。本サービスで同社のZero Data Retentionが有効とは保証しません。日本国外での処理・保存が生じる場合があります。詳細は各事業者の案内をご確認ください。</p>
<h2>Googleユーザーデータの限定的な利用</h2>
<p>Google Workspace APIから受け取った情報の使用・移転は、<a href="https://developers.google.com/workspace/workspace-api-user-data-developer-policy">Google Workspaceユーザーデータ・デベロッパーポリシー</a>のLimited Use要件に従います。利用者に明示した機能の提供・改善、安全運用など認められた目的に限定します。広告配信、データ販売、一般向けAI・機械学習モデルの開発・学習・改善へ転用しません。</p>
<p>運営者による個別データの閲覧は、本人が明示的に認めたサポート、必要なセキュリティ調査、法令への対応等に限定します。</p>
<h2>保存期間と削除</h2>
<p>アプリ内の受信本文・返信案・確認メモは通常30日、本文を含まない監査は180日を期限とし、定期処理で削除します。処理状況により削除が遅れる場合があります。物件情報・FAQは組織の利用中保持します。セッションは30日で失効し、OAuth接続情報は接続中保持します。</p>
<p>Gmailの受付・通知はアプリで一時停止できます。接続解除によりアプリ内の当該接続トークン・保存本文を削除します。Googleアカウントの<a href="https://myaccount.google.com/connections">接続管理</a>でも許可を取り消せます。組織オーナーは組織削除を開始できます。削除・訂正・開示や取扱いに関するご相談は上記連絡先へお願いします。法令上保持が必要な情報は必要な期間保持することがあります。</p>
<p>運営者が別途許可したUATシートは開始から30日で自動記録を終了し、アプリ側のシート連携トークンを削除します。作成したGoogle Sheetsのコピーは所有者のDriveに残り、所有者が削除できます。</p>
<p>バックアップ・外部事業者のログ等には、それぞれの運用・保持期間に従って情報が残る場合があり、全ての複製からの即時削除は保証しません。外部事業者の取扱いはその事業者のポリシーにも従います。</p>
<h2>安全管理と限界</h2>
<p>通信の暗号化、本文・接続トークン・確認メモの保存時暗号化、組織ごとの権限検査、操作監査を使用します。アプリの通常ログに本文・秘密値を出さず、URLクエリをマスクします。障害・誤判定・通知遅延は起こり得るため、必要に応じてAirbnbで直接確認してください。</p>
<h2>関連する事業者の案内</h2>
<ul><li><a href="https://policies.google.com/privacy">Google</a></li><li><a href="https://www.cloudflare.com/privacypolicy/">Cloudflare</a></li><li><a href="https://typesafe.ai/legal/privacy-policy">TypeSafe</a></li><li><a href="https://www.lycorp.co.jp/ja/company/privacypolicy/">LINEヤフー</a></li></ul>
<h2>変更とお問い合わせ</h2>
<p>取扱いを変更する場合は、このページに変更内容と適用日を掲載し、追加の許可が必要な変更では本人の同意を求めます。お問い合わせ：${contact}</p>`,
)
