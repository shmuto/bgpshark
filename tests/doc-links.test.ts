/**
 * Every repository path the prose points at must exist.
 *
 * Markdown links and backticked `docs/…` paths in comments rot silently: when a
 * document is removed or renamed nothing fails, and the next reader (or agent)
 * follows a dead reference or, worse, recreates the file from the stale
 * description. The ablation that pruned `docs/` found replicates stopping to
 * report exactly these dangling references, so they are checked here instead.
 */
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)

/** `[text](target)` and `![alt](target)`, skipping URLs, anchors and mail links. */
function markdownTargets(text: string): string[] {
  const targets: string[] = []
  for (const match of text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = match[1].split('#')[0]
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue
    targets.push(decodeURIComponent(target))
  }
  return targets
}

test('relative links in Markdown files resolve to files in the repository', () => {
  const dangling: string[] = []
  for (const file of tracked.filter((path) => path.endsWith('.md'))) {
    const text = readFileSync(join(root, file), 'utf8')
    for (const target of markdownTargets(text)) {
      // The manual is served from the site root, so its links name public/ paths.
      const base = file.startsWith('src/pages/manual/') ? join(root, 'public') : join(root, dirname(file))
      const resolved = target.startsWith('/') ? join(root, 'public', target) : normalize(join(base, target))
      if (!existsSync(resolved)) dangling.push(`${file} → ${target}`)
    }
  }
  expect(dangling).toEqual([])
})

test('repository paths named in code comments exist', () => {
  const dangling: string[] = []
  const pattern = /\b((?:docs|testlab|tests|src)\/[\w./-]+\.(?:md|ts|tsx))\b/g
  for (const file of tracked.filter((path) => /\.(ts|tsx|js)$/.test(path))) {
    const text = readFileSync(join(root, file), 'utf8')
    for (const match of text.matchAll(pattern)) {
      if (!existsSync(join(root, match[1]))) dangling.push(`${file} → ${match[1]}`)
    }
  }
  expect(dangling).toEqual([])
})
