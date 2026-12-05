/**
 * Coming back from the real window.
 *
 * The window and the panel are two different browsers, so a page that was moved
 * into the window cannot simply be re-docked: the window has to stop being the
 * browser (it was the process), routing has to be handed back to the panel, and
 * the session has to be reopened on the page the human was looking at.
 *
 * Measured 2026-11-29: with none of that, 「切到独立窗口」 then 「浮窗」 moved an
 * empty panel, and closing the window took every session down with it.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserManager } from '../lib/browser.js'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }

function managerWith(mode, url = 'https://site.test/page') {
  const calls = []
  const manager = new BrowserManager({ config: {}, logger: silent })
  manager.mode = mode
  manager.restart = async ({ mode: next } = {}) => {
    calls.push(['restart', next])
    manager.mode = next
    return true
  }
  manager.ensureSession = async (sessionId, options) => {
    calls.push(['ensureSession', sessionId, options?.url])
    return { page: {} }
  }
  manager.pageInfo = async () => {
    if (url === undefined) throw new Error('no page')
    return { url }
  }
  return { manager, calls }
}

test('closeWindow puts a headed browser back on the invisible layer', async () => {
  const { manager, calls } = managerWith('headed')
  manager.sessions.set('s', { id: 's', url: 'https://seen.test/a' })
  const result = await manager.closeWindow()
  assert.equal(result.restarted, true)
  assert.deepEqual(calls, [['restart', 'headless']], 'the window has to stop being the process')
  assert.equal(manager.lastUrls.get('s'), 'https://seen.test/a', 'the page address survives')
})

test('closeWindow on a headless browser does not restart it', async () => {
  const { manager, calls } = managerWith('headless')
  const result = await manager.closeWindow()
  assert.equal(result.restarted, false)
  assert.deepEqual(calls, [])
})

test('a closed window comes back headless with its pages reopened', async () => {
  const { manager, calls } = managerWith('headed')
  manager.ensureBrowser = async () => calls.push(['ensureBrowser'])
  await manager.recoverHeadless([
    ['s', 'https://a.test/'],
    ['t', 'https://b.test/'],
  ])
  assert.equal(manager.forceMode, 'headless', 'the fallback itself is invisible')
  assert.ok(calls.some(([name]) => name === 'ensureBrowser'))
  assert.ok(
    calls.some(([name, id, url]) => name === 'ensureSession' && id === 's' && url === 'https://a.test/'),
    'the first page is reopened on its own address',
  )
  assert.ok(calls.some(([name, id]) => name === 'ensureSession' && id === 't'))
})

function routerWith({ mode = 'headed', windowed = true, url = 'https://site.test/page', panel = true } = {}) {
  const calls = []
  const manager = {
    calls,
    mode,
    restoring: false,
    lastUrls: new Map([['s', 'https://last.test/']]),
    pageInfo: async () => {
      calls.push(['pageInfo'])
      if (url === null || url === undefined) throw new Error('no page')
      return { url }
    },
    closeWindow: async () => {
      calls.push(['closeWindow'])
      manager.mode = 'headless'
      return { restarted: true, entries: [['s', url]] }
    },
    ensureSession: async (sessionId, options) => {
      calls.push(['ensureSession', sessionId, options?.url])
      return { page: {} }
    },
    status: async () => ({ running: true, mode: manager.mode }),
  }
  const hub = {
    calls,
    // Two conversations, one window: `restorePanel` moves the process back under
    // the panel, so the release has to cover both — clearing one id leaves the
    // other marked `windowed` with no window left to answer for it.
    windowed: new Set(windowed ? ['s', 'other'] : []),
    guestAvailable: () => panel,
    clearWindowed: (sessionId) => {
      calls.push(['clearWindowed', sessionId])
      hub.windowed.delete(sessionId)
    },
    clearWindowedAll: () => {
      const had = hub.windowed.size > 0
      calls.push(['clearWindowedAll'])
      hub.windowed.clear()
      return had
    },
    pushState: async () => calls.push(['pushState']),
    waitForGuest: async () => panel,
    callGuest: async (sessionId, method, params) => {
      calls.push(['callGuest', method, params])
      return { moved: true, layer: params.mode }
    },
  }
  return { router: createBrowserRouter({ manager, hub }), calls, manager, hub }
}

test('restorePanel stops the window, clears windowed and reopens the tab on its URL', async () => {
  const { router, calls, hub } = routerWith()
  const result = await router.restorePanel('s')
  assert.equal(result.ok, true)
  assert.equal(result.restarted, true)
  assert.equal(result.url, 'https://site.test/page')
  assert.equal(result.wasWindowed, true)
  assert.equal(hub.windowed.has('s'), false, 'the panel may answer for the page again')
  assert.equal(hub.windowed.has('other'), false, 'every conversation lost that window, not just the caller')
  const order = calls.map(([name]) => name)
  assert.ok(order.indexOf('pageInfo') < order.indexOf('closeWindow'), 'the address is read before the browser stops')
  assert.ok(order.indexOf('closeWindow') < order.indexOf('clearWindowedAll'), 'routing comes back only after the window is gone')
  assert.ok(
    calls.some(([name, id, url]) => name === 'ensureSession' && id === 's' && url === 'https://site.test/page'),
    'the tab is reopened where the window was',
  )
})

test('restorePanel falls back to the remembered URL when the window is already closed', async () => {
  const { router, calls } = routerWith({ url: null })
  const result = await router.restorePanel('s')
  assert.equal(result.url, 'https://last.test/')
  assert.ok(calls.some(([name, id, url]) => name === 'ensureSession' && id === 's' && url === 'https://last.test/'))
})

test('present sidebar while the page is in a window brings it back, then docks it', async () => {
  const { router, calls } = routerWith()
  const result = await router.present('s', 'sidebar')
  assert.equal(result.restored, true)
  assert.equal(result.moved, true, 'the page did move, even though the panel pane did not')
  assert.match(result.note, /brought back from the real browser window/)
  assert.ok(calls.some(([name]) => name === 'closeWindow'), 'the window has to stop first')
  assert.ok(
    calls.some(([name, method, params]) => name === 'callGuest' && method === 'present' && params.mode === 'sidebar'),
    'the panel performs the layout move after the page is back',
  )
})

test('present float while windowed with no panel mounted still reports where the page went', async () => {
  const { router } = routerWith({ panel: false })
  const result = await router.present('s', 'float')
  assert.equal(result.restored, true)
  assert.equal(result.moved, true)
  assert.match(result.note, /no panel is open/)
})
