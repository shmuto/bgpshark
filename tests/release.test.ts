/**
 * A release is a tag `v<version>` pushed on the main commit that set that
 * version. `.github/workflows/release.yml` refuses a tag that does not match
 * package.json and takes the release notes from the version's CHANGELOG.md
 * section — so the section has to exist by the time the version is bumped,
 * which is the pull request this catches.
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const root = new URL('..', import.meta.url).pathname

test('the version in package.json has a CHANGELOG.md section', () => {
  const { version } = JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as { version: string }
  const changelog = readFileSync(`${root}CHANGELOG.md`, 'utf8')
  expect(changelog).toContain(`## [${version}]`)
})
