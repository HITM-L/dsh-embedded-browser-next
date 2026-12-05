import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** A manager whose process-level methods are recorded instead of run. */
function managerIn(mode) {
  const calls = []
  const manager = new BrowserManager({ config: {}, logger: silent })
  manager.mode = mode
  manager.pageInfo = async () => {
    calls.push(['pageInfo'])
    return { url: 'https://site.test/page' }
  }
  manager.restart = async ({ mode: next } = {}) => {
    calls.push(['restart', next])
    manager.mode = next
    return true
  }
  manager.ensureSession = async (sessionId, options) => {
    calls.push(['ensureSession', sessionId, options?.url])
    return { page: {} }
  }
  manager.activateSession = async (sessionId) => {
    calls.push(['activateSession', sessionId])
  }
  manager.pageFor = async () => ({
    send: async (name) => {
      calls.push([name])
    },
  })
  return { manager, calls }
}

test('a headless browser is restarted into a window once', async () => {
  const { manager, calls } = managerIn('headless')
  const result = await manager.openWindow('s')
  assert.equal(result.layer, 'window')
  assert.equal(result.restarted, true)
  assert.equal(result.url, 'https://site.test/page')
  // The URL has to be read before the restart: the page being carried over is
  // the one the human was looking at.
  assert.deepEqual(calls[0], ['pageInfo'])
  assert.deepEqual(calls[1], ['restart', 'headed'])
  assert.ok(
    calls.some((call) => call[0] === 'ensureSession' && call[1] === 's' && call[2] === 'https://site.test/page'),
    'the session is reopened on the page it was showing',
  )
  assert.ok(calls.some((call) => call[0] === 'activateSession' && call[1] === 's'))
  assert.ok(calls.some((call) => call[0] === 'Page.bringToFront'), 'the real window is brought to the front')
})

test('a headed browser is not restarted, and an explicit url wins', async () => {
  const { manager, calls } = managerIn('headed')
  const result = await manager.openWindow('s', { url: 'https://x.test/' })
  assert.equal(result.restarted, false)
  assert.equal(result.url, 'https://x.test/')
  assert.equal(calls.some((call) => call[0] === 'restart'), false)
  // No pageInfo either: an explicit URL means there is nothing to carry over.
  assert.equal(calls.some((call) => call[0] === 'pageInfo'), false)
})

test('a session with no page yet still opens a window', async () => {
  const { manager } = managerIn('headless')
  manager.pageInfo = async () => {
    throw new Error('no page')
  }
  const result = await manager.openWindow('s')
  assert.equal(result.url, null)
  assert.equal(result.layer, 'window')
})
