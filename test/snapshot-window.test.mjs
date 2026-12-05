/**
 * The snapshot sizing policy, away from any browser.
 *
 * This is the part a person feels: too small and the element they need is never
 * listed; too large and one read costs more context than the whole task. The
 * numbers are pinned here so a later "let us just bump the default" has to argue
 * with a test.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  SNAPSHOT_BUDGET_CHARS,
  SNAPSHOT_CAP,
  SNAPSHOT_FLOOR,
  estimateEntryChars,
  snapshotLimit,
  snapshotWindow,
} from '../lib/snapshot-window.js'

test('the floor is 80 and the cap is 240', () => {
  assert.equal(SNAPSHOT_FLOOR, 80)
  assert.equal(SNAPSHOT_CAP, 240)
  assert.ok(SNAPSHOT_BUDGET_CHARS > 0)
})

test('a small page keeps the floor, a big page gets the cap', () => {
  assert.equal(snapshotLimit(3), SNAPSHOT_FLOOR)
  assert.equal(snapshotLimit(120), 120)
  assert.equal(snapshotLimit(300), SNAPSHOT_CAP)
  assert.equal(snapshotLimit(0), SNAPSHOT_FLOOR)
})

test('an explicit count wins over the automatic size', () => {
  assert.equal(snapshotLimit(300, 500), 500)
  assert.equal(snapshotLimit(300, 20), 20)
  assert.equal(snapshotLimit(300, 0), SNAPSHOT_CAP, 'zero means decide, not zero')
  assert.equal(snapshotLimit(300, Number.NaN), SNAPSHOT_CAP)
})

test('a window reports where it starts, where it ends, and whether more follow', () => {
  assert.deepEqual(snapshotWindow(200, 0, 80), { start: 0, end: 80, count: 80, total: 200, more: true })
  assert.deepEqual(snapshotWindow(200, 80, 80), { start: 80, end: 160, count: 80, total: 200, more: true })
  assert.deepEqual(snapshotWindow(200, 160, 80), { start: 160, end: 200, count: 40, total: 200, more: false })
})

test('an offset past the end is empty rather than out of range', () => {
  assert.deepEqual(snapshotWindow(10, 99, 80), { start: 10, end: 10, count: 0, total: 10, more: false })
  assert.deepEqual(snapshotWindow(10, -5, 80), { start: 0, end: 10, count: 10, total: 10, more: false })
})

test('an entry costs its label, its handle, and a little punctuation', () => {
  assert.equal(estimateEntryChars('Save', 'css:#save'), 4 + 9 + 40)
  assert.equal(estimateEntryChars(undefined, undefined), 40)
})
