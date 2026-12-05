/**
 * Which layer the tools are answering from — and telling the model when it moves.
 *
 * Three surfaces exist and they are not interchangeable: a docked panel, a
 * floating panel, and (when the browser itself is a real window) no panel at all.
 * "the page moved" changes what every coordinate and every login means, so a move
 * has to reach the model once, in the answer it is already reading.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')

function makeManager({ mode = 'headless' } = {}) {
  return {
    mode,
    navSeq: 1,
    pageInfo: async () => ({ url: 'cdp://tab', title: 'cdp' }),
    status: async () => ({ running: true, mode }),
  }
}

function makeHub({ panel = false, surface } = {}) {
  const state = { surface }
  return {
    state,
    guestAvailable: () => panel,
    callGuest: async (sessionId, method) => (method === 'pageInfo' ? { url: 'guest://page', title: 'guest' } : { url: 'guest://page' }),
    surfaceOf: () => state.surface,
  }
}

test('no panel and a headed browser reads as the window layer', async () => {
  const router = createBrowserRouter({ manager: makeManager({ mode: 'headed' }), hub: makeHub({ panel: false }) })
  const info = await router.pageInfo('s')
  assert.equal(info.layer, 'window', 'a visible window is a layer, not an absence')
  const status = await router.status('s')
  assert.equal(status.layer, 'window', 'status agrees with pageInfo')
})

test('no panel and a headless browser reads as the headless layer', async () => {
  const router = createBrowserRouter({ manager: makeManager({ mode: 'headless' }), hub: makeHub({ panel: false }) })
  const info = await router.pageInfo('s')
  assert.equal(info.layer, 'headless')
})

test('a panel reports whether it is docked or floating', async () => {
  const docked = createBrowserRouter({ manager: makeManager(), hub: makeHub({ panel: true, surface: 'sidebar' }) })
  assert.equal((await docked.pageInfo('s')).layer, 'sidebar')

  const floated = createBrowserRouter({ manager: makeManager(), hub: makeHub({ panel: true, surface: 'float' }) })
  assert.equal((await floated.pageInfo('s')).layer, 'float')
})

test('a move is announced once, then stops repeating', async () => {
  const hub = makeHub({ panel: true, surface: 'sidebar' })
  const router = createBrowserRouter({ manager: makeManager(), hub })

  const first = await router.pageInfo('s')
  assert.equal(first.layer, 'sidebar')
  assert.equal(first.layerChanged, undefined, 'the first answer states the layer without calling it a change')

  hub.state.surface = 'float'
  const moved = await router.pageInfo('s')
  assert.equal(moved.layer, 'float')
  assert.equal(moved.layerChanged, 'sidebar → float')
  assert.match(String(moved.layerNote), /浮动面板/)

  const settled = await router.pageInfo('s')
  assert.equal(settled.layer, 'float')
  assert.equal(settled.layerChanged, undefined, 'a settled layer is not re-announced on every call')
})
