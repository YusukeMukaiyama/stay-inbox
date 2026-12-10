import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

// Keep the generated second Worker environment in its own module, without merging Cloudflare.Env.
mkdirSync('.wrangler', { recursive: true })
execFileSync(
  'node',
  [
    'node_modules/wrangler/bin/wrangler.js',
    'types',
    '--config',
    'wrangler.managed.ops.jsonc',
    '--include-runtime=false',
    '--strict-vars=false',
    '--env-interface=OpsBindings',
    '.wrangler/ops-types.d.ts',
  ],
  { env: { ...process.env, WRANGLER_LOG_PATH: '.wrangler/logs', WRANGLER_SEND_METRICS: 'false' }, stdio: 'pipe' },
)
const raw = readFileSync('.wrangler/ops-types.d.ts', 'utf8')
const match = raw.match(/interface __BaseEnv_OpsBindings \{([\s\S]*?)\n\}/)
if (!match) throw new Error('ops_binding_generation_failed')
const result =
  '// Generated from wrangler.managed.ops.jsonc by npm run types:ops.\nexport interface OpsBindings {' +
  match[1].replaceAll('"../src/', '"./src/') +
  '\n}\n'
if (process.argv.includes('--check')) {
  if (readFileSync('ops-configuration.d.ts', 'utf8') !== result) throw new Error('ops_bindings_out_of_date')
} else writeFileSync('ops-configuration.d.ts', result)
