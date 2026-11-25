import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The Host refuses to compose a bundle whose declared dsh requirement excludes
// the running release, and the same failure mode is easy to reintroduce by
// pinning `engines.dsh` to one prerelease. Keep the declared range honest with
// release families, and keep the peer ranges consistent with it.
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const range = manifest.engines.dsh

test('the declared dsh range admits every release in the supported family', () => {
  const versions = ['0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5', '0.2.2']
  const excluded = ['0.2.2-rc.2', '0.2.3-rc.1', '0.2.3', '0.3.0']
  for (const version of versions) {
    assert.ok(satisfies(version, range), `${version} must satisfy engines.dsh (${range})`)
  }
  for (const version of excluded) {
    assert.equal(satisfies(version, range), false, `${version} must stay outside engines.dsh (${range})`)
  }
})

test('every dsh peer uses the same supported family as engines.dsh', () => {
  for (const [name, declared] of Object.entries(manifest.peerDependencies)) {
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    assert.equal(declared, range, `${name} must declare the same range as engines.dsh`)
  }
})

// A hand-rolled decoder keeps this test free of a semver dependency: the range
// is a simple conjunction of `>=` and `<` comparators, which is all it needs.
function satisfies(version, declared) {
  const parse = value => {
    const [core, ...rest] = value.split('-')
    const numbers = core.split('.').map(Number)
    return { numbers, prerelease: rest.join('-') ?? '' }
  }
  const compare = (left, right) => {
    const a = parse(left)
    const b = parse(right)
    for (let index = 0; index < 3; index++) {
      if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] < b.numbers[index] ? -1 : 1
    }
    if (a.prerelease === b.prerelease) return 0
    if (a.prerelease === '') return 1
    if (b.prerelease === '') return -1
    return a.prerelease < b.prerelease ? -1 : 1
  }
  return declared.split(/\s+/).filter(Boolean).every(comparator => {
    if (comparator.startsWith('>=')) return compare(version, comparator.slice(2)) >= 0
    if (comparator.startsWith('<')) return compare(version, comparator.slice(1)) < 0
    throw new Error(`unsupported comparator in engines.dsh: ${comparator}`)
  })
}
