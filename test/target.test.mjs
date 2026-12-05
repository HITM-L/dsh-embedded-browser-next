import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTarget, elementKey } from '../lib/browser.js'

test('a bare number is a snapshot index', () => {
  assert.deepEqual(normalizeTarget(0), { index: 0 })
  assert.deepEqual(normalizeTarget(14), { index: 14 })
})

test('an explicit index object still works', () => {
  assert.deepEqual(normalizeTarget({ index: 7 }), { index: 7 })
})

test('a selector wins over an index when both are present', () => {
  // The selector is the stable one, so it is the one that should survive.
  assert.deepEqual(normalizeTarget({ index: 3, selector: '#submit' }), { selector: '#submit' })
})

test('a selector is trimmed, because copy-pasted CSS often carries whitespace', () => {
  assert.deepEqual(normalizeTarget({ selector: '  #submit  ' }), { selector: '#submit' })
})

test('a blank selector falls back to the index instead of matching everything', () => {
  assert.deepEqual(normalizeTarget({ index: 2, selector: '   ' }), { index: 2 })
})

test('no usable target is a readable error, not a silent miss', () => {
  for (const bad of [undefined, null, {}, '3', { selector: '  ' }, { index: '3' }, -1, 1.5]) {
    assert.throws(() => normalizeTarget(bad), /index|selector/i)
  }
})

test('an index target becomes the snapshot attribute lookup', () => {
  assert.equal(elementKey(5), '[data-dsh-bp-index="5"]')
})

test('a selector target is used verbatim', () => {
  assert.equal(elementKey({ selector: '#login button' }), '#login button')
})
