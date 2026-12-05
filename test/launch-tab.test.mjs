import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/**
 * A manager with a fake CDP wire.
 *
 * `pages()` answers a fixed target list and every `closeTarget` is recorded, so
 * the decision under test is "which tabs were closed", not "did a browser
 * process behave". No Chromium is launched.
 */
function managerWith({ mode = 'headed', pages = [], sessions = [], failClose = false, cdp = true } = {}) {
  const manager = new BrowserManager({ config: {}, logger: silent })
  const closed = []
  manager.mode = mode
  manager.sessions = new Map(sessions.map((id) => [id, { id, targetId: id }]))
  manager.cdp = cdp
    ? {
        pages: async () => pages,
        closeTarget: async (id) => {
          if (failClose) throw new Error('target already gone')
          closed.push(id)
        },
      }
    : undefined
  return { manager, closed }
}

const launch = { id: 'launch', url: 'about:blank', type: 'page' }
const tab = (id, url = 'https://example.com/') => ({ id, url, type: 'page' })

test('a headed browser drops the blank tab it was launched with', async () => {
  const { manager, closed } = managerWith({ pages: [launch, tab('s1')], sessions: ['s1'] })
  assert.equal(await manager.dropLaunchTab(), 1)
  assert.deepEqual(closed, ['launch'])
})

test('the new-tab page counts as scaffolding too', async () => {
  const { manager, closed } = managerWith({
    pages: [{ id: 'launch', url: 'chrome://newtab/', type: 'page' }, tab('s1')],
    sessions: ['s1'],
  })
  assert.equal(await manager.dropLaunchTab(), 1)
  assert.deepEqual(closed, ['launch'])
})

test('headless is left alone', async () => {
  const { manager, closed } = managerWith({ mode: 'headless', pages: [launch, tab('s1')], sessions: ['s1'] })
  assert.equal(await manager.dropLaunchTab(), 0)
  assert.deepEqual(closed, [])
})

test('a lone page is never closed, even when it is the blank one', async () => {
  // Chromium exits with its last tab, and that would take every session's page
  // down with it. The guard runs before ownership is considered.
  const { manager, closed } = managerWith({ pages: [launch] })
  assert.equal(await manager.dropLaunchTab(), 0)
  assert.deepEqual(closed, [])
})

test('a session tab sitting on about:blank is not scaffolding', async () => {
  const { manager, closed } = managerWith({
    pages: [{ id: 's1', url: 'about:blank', type: 'page' }, tab('s2')],
    sessions: ['s1', 's2'],
  })
  assert.equal(await manager.dropLaunchTab(), 0)
  assert.deepEqual(closed, [])
})

test('a real page nobody owns is not touched', async () => {
  const { manager, closed } = managerWith({ pages: [tab('stray', 'https://example.com/a'), tab('s1')], sessions: ['s1'] })
  assert.equal(await manager.dropLaunchTab(), 0)
  assert.deepEqual(closed, [])
})

test('several stray blanks are all removed', async () => {
  const { manager, closed } = managerWith({
    pages: [launch, { id: 'launch2', url: 'about:blank', type: 'page' }, tab('s1')],
    sessions: ['s1'],
  })
  assert.equal(await manager.dropLaunchTab(), 2)
  assert.deepEqual(closed, ['launch', 'launch2'])
})

test('a close that fails does not break the session', async () => {
  const { manager } = managerWith({ pages: [launch, tab('s1')], sessions: ['s1'], failClose: true })
  assert.equal(await manager.dropLaunchTab(), 0)
})

test('no cdp yet means nothing to do', async () => {
  const { manager } = managerWith({ pages: [launch, tab('s1')], sessions: ['s1'], cdp: false })
  assert.equal(await manager.dropLaunchTab(), 0)
})

test('ensureSession actually calls it', () => {
  // The method is only useful if opening a tab triggers the sweep. A source
  // assertion is the cheapest way to keep the call from being refactored away;
  // the fake-DOM tests above then cover the decision itself.
  const source = readFileSync(new URL('../lib/browser.js', import.meta.url), 'utf8')
  const start = source.indexOf('async ensureSession(')
  assert.ok(start > 0, 'ensureSession must still exist')
  const body = source.slice(start, source.indexOf('\n  }', source.indexOf('return record', start)))
  assert.match(body, /await this\.dropLaunchTab\(\)/, 'ensureSession must sweep the launch tab')
})
