import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserManager, selectorOfLoc } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** A manager whose page never touches CDP: only the methods under test are stubbed. */
function managerWith(memo, located) {
  const manager = new BrowserManager({ config: {}, logger: silent })
  if (memo !== undefined) manager.refLocs.set('s', new Map(memo))
  manager.locateSelector = async () => located
  manager.evaluate = async () => {}
  return manager
}

test('css locs become their selector', () => {
  assert.equal(selectorOfLoc('css:#save'), '#save')
  assert.equal(selectorOfLoc('css:div:nth-child(2) > button'), 'div:nth-child(2) > button')
})

test('an href loc becomes an attribute selector', () => {
  assert.equal(selectorOfLoc('href:/account/login'), 'a[href="/account/login"]')
})

test('quotes inside an href are escaped, not spliced into the selector', () => {
  assert.equal(selectorOfLoc('href:/a"b'), 'a[href="/a\\"b"]')
})

test('an unrecognised loc is refused rather than guessed at', () => {
  assert.equal(selectorOfLoc(''), undefined)
  assert.equal(selectorOfLoc('name:submit'), undefined)
})

test('a vanished index is recovered through its recorded selector', async () => {
  const manager = managerWith(
    [[14, { loc: 'css:#save', tag: 'button', label: 'Save' }]],
    { found: true, x: 5, y: 6, tag: 'button', label: 'Save' },
  )
  const located = await manager.recoverIndex('s', 14)
  assert.equal(located.recovered, true)
  assert.equal(located.x, 5)
})

test('a different tag on the same selector is not accepted', async () => {
  const manager = managerWith(
    [[14, { loc: 'css:#save', tag: 'button', label: 'Save' }]],
    { found: true, x: 5, y: 6, tag: 'a', label: 'Save' },
  )
  assert.equal(await manager.recoverIndex('s', 14), undefined)
})

test('a different label on the same selector is not accepted', async () => {
  const manager = managerWith(
    [[14, { loc: 'css:#save', tag: 'button', label: 'Save' }]],
    { found: true, x: 5, y: 6, tag: 'button', label: 'Delete' },
  )
  assert.equal(await manager.recoverIndex('s', 14), undefined)
})

test('a long label that only differs past the snapshot cap still matches', async () => {
  const label = 'This is a fairly long aria label that the snapshot would cut'
  const manager = managerWith(
    [[3, { loc: 'css:#go', tag: 'button', label: label.slice(0, 100) }]],
    { found: true, x: 1, y: 2, tag: 'button', label: `${label} and more` },
  )
  const located = await manager.recoverIndex('s', 3)
  assert.equal(located.recovered, true)
})

test('an index with no memo is not recovered', async () => {
  const manager = managerWith([[0, { loc: 'css:#a', tag: 'a', label: 'x' }]], undefined)
  assert.equal(await manager.recoverIndex('s', 9), undefined)
})

test('an unqueryable loc is not recovered', async () => {
  const manager = managerWith([[1, { loc: 'text:submit', tag: 'button', label: 'Submit' }]], { found: true })
  assert.equal(await manager.recoverIndex('s', 1), undefined)
})
