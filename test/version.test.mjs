import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const source = readFileSync(new URL('lib/index.js', root), 'utf8')

/**
 * The version the plugin reports at runtime.
 *
 * Read from source on purpose: `lib/index.js` pulls in the DSH tool registry,
 * which only exists inside a running host, so importing it here would fail for
 * reasons that have nothing to do with the version.
 */
function constVersion(text) {
  const match = /export const VERSION = '([^']+)'/.exec(text)
  assert.ok(match !== null, 'lib/index.js must still export a VERSION constant')
  return match[1]
}

test('the runtime VERSION matches package.json', () => {
  assert.equal(
    constVersion(source),
    pkg.version,
    'lib/index.js VERSION and package.json must be bumped together',
  )
})

test('the runtime VERSION is a plain semver string', () => {
  assert.match(constVersion(source), /^\d+\.\d+\.\d+$/)
})
