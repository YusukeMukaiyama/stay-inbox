import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ignored = new Set(['.git', '.claude', 'node_modules', '.wrangler', 'dist', 'secrets', 'test-results', 'playwright-report'])
async function markdownFiles(dir) {
  const files = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (ignored.has(entry.name) || entry.name.startsWith('.managed-plan')) continue
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) files.push(...await markdownFiles(path))
    else if (entry.isFile() && entry.name.endsWith('.md')) files.push(path)
  }
  return files
}
const scripts = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).scripts
const errors = [], files = await markdownFiles(root)
let links = 0
for (const file of files) {
  const source = await readFile(file, 'utf8')
  // Local targets only. No network, anchor policy, prose wording, or remote status checks.
  const prose = source.replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, '')
  for (const match of prose.matchAll(/!?\[[^\]\n]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+['"][^)]*)?\)/g)) {
    const target = match[1] ?? match[2]
    if (!target || /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue
    const path = target.split(/[?#]/)[0]
    if (!path) continue
    links++
    // A link that leaves the repository only works on the machine that wrote it.
    if (relative(root, resolve(dirname(file), decodeURIComponent(path))).startsWith('..')) {
      errors.push(`${relative(root, file)}: link outside repository ${target}`)
      continue
    }
    try { await stat(resolve(dirname(file), decodeURIComponent(path))) }
    catch { errors.push(`${relative(root, file)}: missing local link ${target}`) }
  }
  for (const match of source.matchAll(/\bnpm run ([a-z][a-z0-9:_-]*)/g)) {
    if (!Object.hasOwn(scripts, match[1])) errors.push(`${relative(root, file)}: unknown npm script ${match[1]}`)
  }
}
if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1 }
else console.log(`docs_ok: ${files.length} Markdown files, ${links} local links; npm scripts exist`)
