import {cloudflareTest,readD1Migrations} from '@cloudflare/vitest-plugin'
import {defineConfig} from 'vitest/config'
import {createHash} from 'node:crypto'
const hashes=['owner@example.test','host@example.test','viewer@example.test'].map(s=>createHash('sha256').update(s).digest('base64url'))
export default defineConfig({
 plugins:[cloudflareTest({remoteBindings:false,wrangler:{configPath:'./wrangler.managed.test.jsonc'},miniflare:{
  bindings:{TEST_MIGRATIONS:await readD1Migrations('./migrations/managed'),BETA_ENABLED:'true',SEMANTIC_FAQ_ENABLED:'true',PILOT_MODE:'false',PILOT_SCOPE:'',LIVE_REVIEW_ENABLED:'false',
   ACCESS_MODE:'private',PRIVATE_USER_HASHES:JSON.stringify(hashes),DELIVERY_MODE:'draft_only',GMAIL_ACCESS_MODE:'readonly',SEND_ENABLED:'false',AUTO_SEND_ENABLED:'false',EXCEPTION_DRAFTS_ENABLED:'false',LINE_NOTIFICATIONS_ENABLED:'false',
   LINE_CHANNEL_SECRET:'synthetic-secret',LINE_OFFICIAL_ACCOUNT_ID:'@synthetic'},
  outboundService:'managed-test-egress',workers:[{name:'managed-test-egress',compatibilityDate:'2026-10-07',modules:true,scriptPath:'./test-managed-worker/synthetic-egress.js'}],
 }})],
 test:{include:['test-managed-beta/**/*.test.ts']},
})
