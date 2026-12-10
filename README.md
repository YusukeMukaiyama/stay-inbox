# Stay Inbox

民泊ホスト向けの、ゲストの問い合わせへの返信案サービスです。AirbnbからGmailに届く通知を読み、物件情報とFAQを根拠にした返信案をLINEに届けます。ゲストへの返信は、ホストが案を確かめてからAirbnbで行います。

個人開発です。2026年8月にMVPを作り、10月下旬から招待制で、知人の民泊ホストの物件で本番運用しています。このリポジトリは公開用に整理したコピーです。物件名・人名・メール本文などは合成データに置き換えています（[公開版で省いたもの](#公開版で省いたもの)）。

## 解いた課題

- 問い合わせはAirbnb上で多言語（日・英・中・韓）で届き、同じ質問（チェックイン時刻、Wi-Fi、駐車場、ゴミ出しなど）が繰り返されます。ホストは毎回、物件の決まりを思い出して書き直していました。
- 一方で、返金・苦情・鍵の紛失・人数変更などは、機械が答えてはいけない問い合わせです。
- そこで「確認済みの物件情報から返信案を作って手元に届ける」ことに絞り、送信の判断は人に残しました。

## 画面（合成データ）

| FAQに基づく返信案 | FAQにない質問（確認事項つきの参考案） | 至急の問い合わせ |
|---|---|---|
| ![FAQに基づく返信案](docs/images/line-card-faq.png) | ![参考案](docs/images/line-card-reference.png) | ![至急](docs/images/line-card-urgent.png) |

`scripts/managed/build-line-menu.ts` と `scripts/managed/preview-line-cards.ts` で、合成データから作った画像です。

## 構成

```mermaid
flowchart LR
  A[Airbnb] -- 通知メール --> G[Gmail]
  G -- watch --> P[Google Pub/Sub]
  P -- OIDC付きpush --> W[Worker<br/>/webhooks/gmail]
  W --> Q[Queues]
  Q --> DO[Durable Object<br/>メールボックスごとに直列化]
  DO -- 読み取り専用 --> G
  DO --> J[判定<br/>危険語・質問分類・FAQ照合]
  J --> D1[(D1<br/>本文は暗号化して保存)]
  J --> AI[Workers AI<br/>翻訳・参考案]
  DO --> L[LINE Messaging API]
  L --> H[ホスト]
  H -- 案を確かめて返信 --> A
  C[Cron] --> W
  O[運用監視Worker<br/>Service Binding] -.-> W
```

- Cloudflare Workers 1本で、画面（`/`）、API（`/api/*`）、Webhook（Gmail・LINE）、Queueの処理、Cron（受信の補完、日次監査）を受け持ちます。
- 同じメールボックスの処理はDurable Objectで直列化し、重複通知や同時実行で返信案が二重にできないようにしています。
- 質問の分類とFAQの照合は外部の判定API（TypeSafe Jev）、翻訳とFAQ外の参考案はWorkers AI（Gemma）で行います。
- 運用監視のWorkerは公開URLを持たず、Service Binding（RPC）でだけ本体と話します。

## 安全設計

**既定は返信案だけです。** ゲストへの送信は、設定の4つ（`DELIVERY_MODE`・`SEND_ENABLED`・`GMAIL_ACCESS_MODE`・`AUTO_SEND_ENABLED`）がすべて送信側にそろわない限り起きません。本番はGmailを読み取り専用で接続し、送信は止めています。

**自動送信は条件付きです**（`src/managed/safety.ts` の `decideManaged`）。次をすべて満たすときだけ「自動送信可」になり、1つでも欠ければ人の確認に回ります。

- 危険語の検査（鍵・事故・返金など）に当たらない
- 判定APIの結果が揃い、モデルの版が設定と一致する
- 返金・苦情・予約変更・安全・法律など10項目のリスク確率がすべて0.01以下
- 照合したFAQの分類・言語が一致し、選択の確信度が0.99以上
- 物件情報が確認済みで、テンプレートの値が欠けていない
- 物件が自動モードで、そのFAQにホストが自動送信を許可している
- 評価済みのモデル・評価ID・言語でだけ解禁する（評価していない言語は送らない）

**分からない質問には断定しません。** FAQにない質問には参考案を出しますが、物件の決まりや会話の中に根拠がない事実は書かず、`【時刻】` のような空欄にして「返信前に確認すること」として示します（`src/managed/reference-prediction.ts`、`src/managed/reference-blank.ts`）。

**至急の問い合わせは、案を作らずにすぐ知らせます。** 「鍵が開かない」などは返信案を作らず、至急のカードで元の会話を開くよう促します。

**個人情報の扱い**

- OAuthトークンと本文は、鍵リング付きのAES-GCMで暗号化してD1に保存します（鍵の入れ替えに対応）。
- モデルへ送る前に、メールアドレス・電話番号・URL・住所・暗証番号・人名などを置き換えます（`src/managed/model-privacy.ts`）。
- ログには本文・個人情報・外部APIの生のエラーを出しません。

**入口の守り**

- Googleログインは、PKCE・state・nonceを検証します。ログイン開始時のこれらの値はDBに書かず、暗号化したCookieに入れます。未認証の要求で記録を埋めて、ほかの人のログインを止められないようにするためです。
- 利用者は招待制の許可リストで絞ります。組織のメンバーは、本人がGoogleでログインして招待を受けたときだけ加わります。
- 画面からのAPIは、セッションCookieと、変更系ではOriginとCSRFトークンを照合します。
- Gmail（Pub/Sub）のWebhookはGoogleのOIDCトークンの署名・発行者・宛先・サービスアカウントを、LINEのWebhookは署名（HMAC-SHA256）を検証します。
- ログインとWebhookには、送信元ごと（IPv6は/64単位）と全体のレート制限をかけています。全体の枠は、ログイン・Gmail・LINEで分けています。Webhookは、DBや外部への通信より先に受付の検査をします。
- 1つの会話についてAIで判定するのは、1日10通までです。超えた分はAIを通さず「確認が必要」として残します。1人のゲストが、組織全体の判定回数やLINEの通数を使い切れないようにするためです。

## 技術スタック

- TypeScript、Zod
- Cloudflare Workers・D1・Durable Objects・Queues・Workers AI（Gemma）・Rate Limiting・Service Bindings
- Gmail API・Google OAuth・Google Pub/Sub、LINE Messaging API、TypeSafe Jev（質問の分類）
- Vitest（`@cloudflare/vitest-plugin` でworkerd上のD1・Durable Objectsを含めて実行）、Playwright、GitHub Actions
- 開発はClaude CodeとCodexを使ったAI駆動で進めました。

コードの規模は、`src` が約33,700行（自動生成を除く）、テストが約38,600行です。D1のマイグレーションは29本です。

## テストとCI

件数は2026-12-10にこのリポジトリで数え直したものです。

| 種類 | コマンド | 件数 |
|---|---|---|
| 単体テスト | `npm run test:managed` | 1,493 |
| Worker上の統合テスト（workerd・D1・Durable Objects） | `npm run test:managed:worker` | 996 |
| ブラウザテスト（Playwright） | `npm run test:managed:browser` | 165 |

- テストはすべて合成データと模擬のfetchで動き、外部API・実メール・実トークンを使いません。外部へ出ようとする通信は失敗させます。
- CIは、静的検査と単体テスト、Worker上のテスト3分割、ブラウザテスト2分割を並列に走らせ、全部の成功を最後にまとめて確かめます（`.github/workflows/ci.yml`）。並列化で、1回あたり約10分かかっていたCIを約2分にしました（元のリポジトリのGitHub Actionsで計測）。
- Actionsはコミットのハッシュで固定し、チェックアウトの認証情報を残しません。

## ローカルで動かす

Node.js 22以上。クラウドの資源と実APIのキーは要りません。

```sh
npm ci
npm run check            # 文書・整形・型・単体・評価記録の整合・UI生成物・Worker上のテスト
npm run bundle:managed   # Workerのバンドル確認（--dry-run。デプロイしない）
```

合成データの画面（送信・OAuth・外部APIなし）:

```sh
npm run preview:managed  # http://127.0.0.1:8793
```

ブラウザテスト（初回だけChromiumを入れる）:

```sh
npx playwright install chromium --only-shell
npm run test:managed:browser
```

ローカルのWorker（ログイン前の画面と `/health` まで。OAuthは秘密値がないと503で止まります）:

```sh
cp .dev.vars.example .dev.vars   # プレースホルダーのまま
npx wrangler d1 migrations apply managed-mail --local --config wrangler.managed.jsonc
npm run dev:managed
```

`wrangler.managed.test.jsonc` のゼロ鍵や送信許可はテスト専用です。デプロイ用の設定（実際のアカウントID・資源ID・ドメイン）はリポジトリに置かず、`wrangler.managed.staging.example.jsonc` を元にGit管理外で作ります。

## リポジトリの構成

| パス | 内容 |
|---|---|
| `src/managed/` | 本体のWorker（画面・API・Webhook・Queue・Durable Object・判定・通知） |
| `src/operations/` | 運用監視のWorker |
| `src/*.ts` | Airbnb通知メールのパーサー、Pub/SubのOIDC検証など共通部品 |
| `migrations/managed/` | D1のスキーマ（追加だけのSQL） |
| `test-managed*/` | 単体・Worker上・ブラウザのテスト |
| `scripts/managed/` | UIの生成、オフライン評価、設定の検査 |
| `evaluation/jev/` | 判定APIの評価記録（合成データ。事前登録・凍結・ハッシュで固定）。`real-mail-20261015/` は実メールでの確認の後に別に作った合成問題で、実メールの本文は含みません |
| `DESIGN.md`、`docs/managed-design-system.md` | 画面とLINEカードのデザインの決まり |

## 公開版で省いたもの

- 実在の物件名・住所・最寄り駅、ホストとゲストの名前、メール本文、メールアドレス。物件名は「松・竹・梅」、テスト用の通知メールは人名・日付・本文・画像URLを架空の値に置き換えました。
- 社内向けの文書（引継書、作業記録、運用手順書、実データでの検証レポート）と、実データを使った評価の資料。合成データでの評価の記録（`evaluation/jev/` の計画・報告）は、検査がハッシュで照合するため残しています。
- 本番の運用スクリプト（デプロイ、本番DBの補正、LINEメニューの反映）と、実データのアーカイブを取り込むスクリプト。
- デプロイ用の設定（アカウントID、D1・Queueの実ID、本番のドメインとURL）と秘密値。
- 開発の履歴。コミットは公開用に作り直しています。

## ライセンス

ライセンスは付与していません。閲覧のための公開で、著作権は作者が留保します。
