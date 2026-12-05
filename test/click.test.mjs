import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/**
 * A manager whose page is a recorder. `clickAt` only needs `pageFor` and a
 * `send` on the page, so the whole CDP layer stays out of the test.
 */
function recorder() {
  const manager = new BrowserManager({ config: {}, logger: silent })
  const calls = []
  manager.pageFor = async () => ({
    send: async (method, params) => {
      calls.push({ method, params })
    },
  })
  return { manager, calls }
}

/** Mouse events as `type:clickCount`, dropping everything that is not a gesture. */
function gesture(calls) {
  return calls
    .filter((call) => call.method === 'Input.dispatchMouseEvent')
    .map((call) => `${call.params.type}:${call.params.clickCount ?? '-'}`)
}

test('a single click sends one press/release pair at clickCount 1', async () => {
  const { manager, calls } = recorder()
  await manager.clickAt('s', { x: 10, y: 20 }, {})
  assert.deepEqual(gesture(calls), [
    'mouseMoved:-',
    'mousePressed:1',
    'mouseReleased:1',
  ])
})

test('a double click ramps clickCount 1 then 2 instead of repeating count 2', async () => {
  const { manager, calls } = recorder()
  await manager.clickAt('s', { x: 10, y: 20 }, { double: true })

  // Chromium dispatches `dblclick` for every release whose clickCount is 2, so
  // two count=2 pairs fire it twice and a page counter reads 2 instead of 1.
  assert.deepEqual(gesture(calls), [
    'mouseMoved:-',
    'mousePressed:1',
    'mouseReleased:1',
    'mousePressed:2',
    'mouseReleased:2',
  ])

  const countTwos = gesture(calls).filter((step) => step.endsWith(':2'))
  assert.equal(countTwos.length, 2, 'exactly one press and one release may carry count 2')
})

test('clicks keep the resolved point and the left button', async () => {
  const { manager, calls } = recorder()
  await manager.clickAt('s', { x: 7, y: 9 }, {})
  const pressed = calls.find((call) => call.params?.type === 'mousePressed')
  assert.equal(pressed.params.x, 7)
  assert.equal(pressed.params.y, 9)
  assert.equal(pressed.params.button, 'left')
  assert.equal(pressed.params.buttons, 1)
})

/**
 * A selector that names several elements resolves to the first — that is what a
 * browser does, and it stays. What must not happen is reporting bare success: a
 * model reading `{found: true}` concludes it clicked the element it described.
 * The count has to travel back so the ambiguity is visible.
 *
 * (Click-by-label lives in `click-text.test.mjs` since 0.11.33: it no longer
 * reads a snapshot, it resolves the text inside the page.)
 */
test('a selector matching several elements clicks the first and says how many there were', async () => {
  const manager = new BrowserManager({ config: {}, logger: silent })
  manager.pageFor = async () => ({
    evaluate: async () =>
      JSON.stringify({ found: true, matches: 5, x: 52, y: 450, tag: 'span', label: 'dup0' }),
    send: async () => {},
  })
  manager.evaluate = async () => true

  const result = await manager.click('s', { selector: '#dups .dup' })
  assert.equal(result.found, true)
  assert.equal(result.matches, 5)
  assert.equal(result.ambiguous, true)
  assert.match(result.hint, /matched 5 elements/)
})

test('an unambiguous selector reports the single match and no ambiguity flag', async () => {
  const manager = new BrowserManager({ config: {}, logger: silent })
  manager.pageFor = async () => ({
    evaluate: async () => JSON.stringify({ found: true, matches: 1, x: 10, y: 20, tag: 'button', label: 'ok' }),
    send: async () => {},
  })
  manager.evaluate = async () => true

  const result = await manager.click('s', { selector: '#only-one' })
  assert.equal(result.found, true)
  assert.equal(result.matches, 1, 'the count is always reported, so "one match" is visible too')
  assert.equal(result.ambiguous, undefined, 'one match is not an ambiguity')
})
