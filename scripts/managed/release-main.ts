import { execFileSync, spawnSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'

const mainRef = 'refs/heads/main'
const sha = /^[a-f0-9]{40}$/
export function requireReleaseCommitOnMain(repository: string, head: string, cwd = process.cwd()) {
  if (!sha.test(head)) throw new Error('release_commit_invalid')
  const gitOptions: ExecFileSyncOptionsWithStringEncoding = {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  }
  const gitStatus = (args: string[]) => spawnSync('git', args, { ...gitOptions, stdio: 'ignore' }).status

  let main: string
  try {
    const [tip, ref] = execFileSync('git', ['ls-remote', '--exit-code', repository, mainRef], gitOptions)
      .trim()
      .split(/\s+/)
    if (!sha.test(tip) || ref !== mainRef) throw new Error('release_main_ref_invalid')
    if (gitStatus(['cat-file', '-e', tip + '^{commit}']) !== 0)
      execFileSync('git', ['fetch', '--no-tags', '--no-write-fetch-head', repository, tip], gitOptions)
    main = tip
  } catch {
    throw new Error('release_main_unavailable: verify access to the canonical GitHub main branch')
  }

  const ancestry = gitStatus(['merge-base', '--is-ancestor', head, main])
  if (ancestry === 1)
    throw new Error('release_commit_not_on_main: merge the release through GitHub and deploy a commit from main')
  if (ancestry !== 0) throw new Error('release_main_ancestry_unavailable')
}
