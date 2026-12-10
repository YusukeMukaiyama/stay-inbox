import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'
export default defineConfig({
  plugins:[cloudflareTest({remoteBindings:false,wrangler:{configPath:'./wrangler.managed.test.jsonc'},
    miniflare:{bindings:{TEST_MIGRATIONS:await readD1Migrations('./migrations/managed')},
      // Native fetch still runs in workerd; only its network destination is replaced.
      // Unmatched requests cannot escape to Google, Jev, or another external service.
      outboundService:'managed-test-egress',workers:[{
        name:'managed-test-egress',compatibilityDate:'2026-10-07',modules:true,
        scriptPath:'./test-managed-worker/synthetic-egress.js',
      }]}})],
  test:{include:['test-managed-worker/**/*.test.ts']},
})
