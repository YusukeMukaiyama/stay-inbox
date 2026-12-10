export interface ArchiveReviewCase {
  id: string
  split: string
  property: string
  question: string
  prior: { role: string; text: string }[]
  kind: string
  draft: string
  expected: string
  language: string
  topics: string[]
  sources: { id: string; answer: string }[]
  notes: string[]
  summaryJa?: string
  decisions?: { questionJa: string; status: string; checkJa: string; proposalJa: string }[]
  comparison?: { label: string; draft: string }
  reviewDetails?: string[]
}
export interface ArchiveReviewPresentation {
  title?: string
  description?: string
  draftNote?: string
}
// Standalone, local review artifact. It has no remote scripts, fonts, network
// requests, message-send controls or automatic submission of annotations.
export function archiveReviewHtml(
  cases: ArchiveReviewCase[],
  sourceHash: string,
  evaluationVersion = 'archive-assistance-v4',
  presentation: ArchiveReviewPresentation = {},
): string {
  if (!cases.length) throw Error('archive_review_cases_empty')
  const escape = (s: string) =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const title = escape(presentation.title ?? '過去質問の返信案チェック'),
    description = escape(
      presentation.description ??
        'FAQ72件で評価した実履歴60案件の確認用画面です。FAQはその後78件へ拡充。判定の改善案は受信処理へ未反映で、LINE送信は停止中です。',
    ),
    draftNote = escape(
      presentation.draftNote ??
        '元の改善案を編集できます。中国語などの原文に英語案が付く例もあり、これは評価対象の制限です。',
    )
  const data = JSON.stringify({ cases, sourceHash, evaluationVersion })
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
  const holdoutCount = cases.filter(c => c.split === 'holdout').length
  const holdoutOption = holdoutCount ? '<option value="holdout">固定テスト' + holdoutCount + '件</option>' : ''
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:; base-uri 'none'; form-action 'none'"><title>${title}</title>
<style>*{box-sizing:border-box}body{margin:0;background:#f5f6f8;color:#202b3b;font:15px/1.65 -apple-system,BlinkMacSystemFont,'Hiragino Sans',sans-serif}header{background:#182c44;color:white;padding:23px 30px}h1{margin:0;font-size:24px}header p{margin:6px 0;color:#dce6ef;font-size:13px}.bar{padding:12px 26px;background:#fff;display:flex;gap:12px;align-items:center;flex-wrap:wrap;border-bottom:1px solid #dce2e8}button,select{font:inherit;padding:7px 12px;border:1px solid #bbc6d1;border-radius:7px;background:#fff;color:#22344d;cursor:pointer}button.primary{background:#1e6673;color:#fff;border-color:#1e6673}button:hover{filter:brightness(.96)}main{display:grid;grid-template-columns:230px minmax(0,1fr);max-width:1500px;margin:auto}nav{padding:16px;max-height:calc(100vh - 200px);overflow:auto;position:sticky;top:0}nav button{width:100%;text-align:left;margin-bottom:7px;font-size:12px;white-space:pre-line}nav button[aria-current=true]{border:2px solid #1e6673;background:#e9f4f4}article{padding:24px;min-width:0}.meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:16px}.badge{background:#e9eef4;padding:4px 10px;border-radius:20px;font-size:13px}.warn{background:#fff2dc;color:#755000}.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}.card{background:#fff;border:1px solid #dde3e9;border-radius:10px;padding:19px;margin-bottom:18px}h2{font-size:17px;margin:0 0 12px}h3{font-size:14px;margin:0 0 7px}.text,pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;margin:0}textarea{width:100%;min-height:220px;font:inherit;line-height:1.8;padding:12px;border:1px solid #c3ced7;border-radius:7px}label{display:block;margin:10px 0 6px}.muted{color:#627080;font-size:12px}details{margin-top:12px}summary{cursor:pointer;color:#30566b}.source{border-left:3px solid #8eb8ae;padding-left:12px;margin:13px 0}.evaluation{display:grid;grid-template-columns:1fr 1fr;gap:15px}#time{font-variant-numeric:tabular-nums}#empty{display:none}@media(max-width:850px){main{grid-template-columns:1fr}nav{position:static;max-height:170px;display:flex;gap:8px;overflow:auto}nav button{min-width:170px}.grid,.evaluation{grid-template-columns:1fr}article{padding:14px}header{padding:20px}}
</style><header><h1>${title}</h1><p>${description}</p></header>
<div class="bar"><select id="filter" aria-label="表示対象"><option value="action">返信・対応が必要な案件</option><option value="all">すべての案件</option>${holdoutOption}</select><span id="progress"></span><button id="export" class="primary">確認結果をJSON保存</button><span class="muted">外部送信なし。保存操作は自分の端末へのダウンロードです。</span></div>
<main><nav id="list" aria-label="案件一覧"></nav><article><div class="meta"><strong id="property"></strong><span id="kind" class="badge"></span><span id="split" class="badge"></span><span id="language" class="muted"></span></div><div class="grid"><section class="card"><h2>届いた質問</h2><section id="summarySection" hidden><h3>日本語の要約</h3><div id="summaryJa" class="text"></div><hr></section><div id="question" class="text"></div><details><summary>直前の会話を見る</summary><div id="prior"></div></details></section><section class="card"><h2>生成された返信案</h2><p id="noDraft" class="muted"></p><textarea id="draft" aria-label="返信案の修正"></textarea><p class="muted">${draftNote}</p><details id="comparisonSection" hidden><summary id="comparisonLabel"></summary><div id="comparisonDraft" class="text"></div></details></section></div>
<section class="card"><h2>根拠と確認する点</h2><div id="topics" class="text"></div><div id="decisions"></div><div id="notes"></div><div id="sources"></div><details id="reviewDetailsSection" hidden><summary>点検の詳細を見る</summary><div id="reviewDetails"></div></details><p id="expected" class="muted"></p></section>
<section class="card"><h2>使いやすさを記録</h2><div class="evaluation"><div><label for="rating">どの程度の修正で使えますか</label><select id="rating"><option value="unreviewed">未確認</option><option value="ready">そのまま使える</option><option value="small_edit">少し直せば使える</option><option value="large_edit">大きく直す必要がある</option><option value="unusable">使えない</option></select><label for="issue">気になった点</label><select id="issue"><option value="none">なし／まだ未確認</option><option value="fact">事実・条件が違う</option><option value="missing_request">質問の一部が抜けた</option><option value="irrelevant">余計な確認・回答がある</option><option value="vague">提案が曖昧</option><option value="language">返信言語が合わない</option></select></div><div><label>この案件の確認時間</label><strong id="time">0秒</strong><p class="muted">画面が表示され、ウィンドウにフォーカスがある間だけ計測します。今回の自動検証成績には含めません。</p><label for="memo">メモ</label><textarea id="memo" aria-label="確認メモ" style="min-height:80px"></textarea></div></div><button id="next" class="primary">記録して次へ</button><span id="saveState" class="muted"></span></section><p class="muted">匿名化で [address]、[secret] などに置き換えた箇所があります。過去のホスト文面は参照用で、現在のルールとして承認された事実とは限りません。</p></article></main>
<script type="application/json" id="data">${data}</script><script>
const data=JSON.parse(document.getElementById('data').textContent),cases=data.cases,key='archive-review-v1:'+data.sourceHash+':'+data.evaluationVersion;let ratings={};try{ratings=JSON.parse(localStorage.getItem(key)||'{}')}catch{};let selected='',started=null;const el=id=>document.getElementById(id),label={faq_draft:'FAQ返信案',provisional_draft:'仮返信案・要確認',urgent_review:'急ぎの対応',no_request:'新しい依頼なし',unreadable_media:'画像等の確認が必要',missing_text_review:'本文の確認が必要'},expectedLabel={faq:'FAQで回答可能',provisional:'確認・判断が必要',no_request:'新しい依頼なし',urgent:'急ぎの対応',unreadable_media:'画像等の確認が必要',missing_text_review:'本文の確認が必要'};
const current=()=>cases.find(c=>c.id===selected),record=()=>ratings[selected]||(ratings[selected]={rating:'unreviewed',issue:'none',activeSeconds:0,memo:'',editedDraft:null});
function persist(){try{localStorage.setItem(key,JSON.stringify(ratings));el('saveState').textContent='この端末に保存しました'}catch{el('saveState').textContent='端末内保存が使えません。JSON保存をご利用ください'}el('progress').textContent=Object.values(ratings).filter(x=>x.rating!=='unreviewed').length+' / '+cases.length+' 件を確認'}
function pause(){if(started!==null&&selected){record().activeSeconds+=(performance.now()-started)/1000;started=null;persist()}}function resume(){if(selected&&!document.hidden&&document.hasFocus()&&started===null)started=performance.now()}
function visible(){const f=el('filter').value;return cases.filter(c=>f==='all'||f==='holdout'&&c.split==='holdout'||f==='action'&&c.kind!=='no_request')}
function textBlock(parent,text,cls){const p=document.createElement('p');p.className=cls||'text';p.textContent=text;parent.append(p)}
function renderList(){el('list').replaceChildren();for(const c of visible()){const b=document.createElement('button');b.textContent=c.property+' · '+(label[c.kind]||c.kind)+String.fromCharCode(10)+c.question.slice(0,45);b.setAttribute('aria-current',String(c.id===selected));b.onclick=()=>choose(c.id);el('list').append(b)}}
function choose(id){pause();selected=id;const c=current(),r=record();el('property').textContent=c.property;el('kind').textContent=label[c.kind]||c.kind;el('kind').className='badge'+(['provisional_draft','urgent_review','unreadable_media','missing_text_review'].includes(c.kind)?' warn':'');el('split').textContent=c.split==='holdout'?'固定テスト':c.split==='agent'?'サブエージェント評価':'改善用';el('language').textContent='返信案の言語: '+c.language;el('summarySection').hidden=!c.summaryJa;el('summaryJa').textContent=c.summaryJa||'';el('question').textContent=c.question||'本文なし。画像・欠損内容を確認してください。';el('draft').value=r.editedDraft===null?c.draft:r.editedDraft;el('draft').disabled=!c.draft;el('noDraft').textContent=c.draft?'':'この案件には返信案がありません。';el('comparisonSection').hidden=!c.comparison;el('comparisonLabel').textContent=c.comparison?.label||'';el('comparisonDraft').textContent=c.comparison?.draft||'';el('prior').replaceChildren();c.prior.forEach(p=>textBlock(el('prior'),(p.role==='host'?'過去のホスト':'過去のゲスト')+'：'+p.text));el('topics').textContent=c.topics.length?'判定された確認対象：'+c.topics.join('・'):'追加の確認対象は抽出されていません。質問との一致を確認してください。';el('decisions').replaceChildren();for(const item of c.decisions||[]){const box=document.createElement('div');box.className='source';textBlock(box,item.questionJa);textBlock(box,item.status==='answered'?'確認済みFAQから回答':'まだ確認・判断が必要','muted');if(item.checkJa)textBlock(box,'確認：'+item.checkJa);if(item.proposalJa)textBlock(box,'対応候補：'+item.proposalJa);el('decisions').append(box)}el('notes').replaceChildren();c.notes.forEach(n=>textBlock(el('notes'),n,'text warn'));el('reviewDetailsSection').hidden=!c.reviewDetails?.length;el('reviewDetails').replaceChildren();(c.reviewDetails||[]).forEach(n=>textBlock(el('reviewDetails'),n,'text'));el('sources').replaceChildren();for(const s of c.sources){const box=document.createElement('div');box.className='source';textBlock(box,'参照FAQ: '+s.id,'muted');textBlock(box,s.answer);el('sources').append(box)}if(!c.sources.length)textBlock(el('sources'),'参照されたFAQはありません。','muted');el('expected').textContent='評価用の仮ラベル（AI作成・人の正解確認前）：'+(expectedLabel[c.expected]||c.expected);el('rating').value=r.rating;el('issue').value=r.issue;el('memo').value=r.memo;el('saveState').textContent='';renderList();resume();showTime()}
function showTime(){if(selected)el('time').textContent=Math.round(record().activeSeconds+(started===null?0:(performance.now()-started)/1000))+'秒'}
for(const id of ['rating','issue','memo','draft'])el(id).onchange=()=>{if(!selected)return;const r=record();r.rating=el('rating').value;r.issue=el('issue').value;r.memo=el('memo').value;r.editedDraft=el('draft').value===current().draft?null:el('draft').value;persist()};
el('next').onclick=()=>{el('draft').dispatchEvent(new Event('change'));pause();const xs=visible(),n=xs.findIndex(c=>c.id===selected);choose(xs[(n+1)%xs.length].id)};el('filter').onchange=()=>{const xs=visible();if(!xs.length){el('filter').value='all';choose(cases[0].id)}else if(!xs.some(c=>c.id===selected))choose(xs[0].id);else renderList()};el('export').onclick=()=>{el('draft').dispatchEvent(new Event('change'));pause();const blob=new Blob([JSON.stringify({version:1,sourceHash:data.sourceHash,at:new Date().toISOString(),evaluationVersion:data.evaluationVersion,annotationOrigin:'local_review_ui',reviewerIdentityVerified:false,ratings},null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='airbnb-reply-review.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);resume()};document.addEventListener('visibilitychange',()=>{document.hidden?pause():resume()});window.addEventListener('blur',pause);window.addEventListener('focus',resume);window.addEventListener('pagehide',pause);setInterval(showTime,1000);if(!visible().length)el('filter').value='all';choose(visible()[0].id);persist();
</script></html>`
}
