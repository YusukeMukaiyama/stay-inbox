import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { requireReleaseCommitOnMain } from '../scripts/managed/release-main'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const commit = (cwd: string, message: string) =>
  git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', message)

it('accepts a verified main ancestor and rejects an unpublished release in the same checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'stay-inbox-release-'))
  try {
    const upstream = join(root, 'upstream')
    const local = join(root, 'release')
    git(root, 'init', '-b', 'main', upstream)
    commit(upstream, 'Currently deployed')
    const deployed = git(upstream, 'rev-parse', 'HEAD')
    git(root, 'clone', upstream, local)
    git(local, 'switch', '-c', 'release')
    commit(local, 'Local-only release')
    const unpublished = git(local, 'rev-parse', 'HEAD')
    commit(upstream, 'New upstream commit, unknown to the local checkout')

    expect(() => requireReleaseCommitOnMain(upstream, deployed, local)).not.toThrow()
    expect(() => requireReleaseCommitOnMain(upstream, unpublished, local)).toThrow('release_commit_not_on_main')
    expect(() => requireReleaseCommitOnMain(join(root, 'missing'), deployed, local)).toThrow('release_main_unavailable')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
