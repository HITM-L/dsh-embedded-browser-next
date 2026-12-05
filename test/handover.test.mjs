import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** A manager with one live session and a fake CDP wire; no browser involved. */
function managerWith({ mode = 'headed', port = 9222 } = {}) {
  const manager = new BrowserManager({ config: {}, logger: silent })
  const events = []
  manager.mode = mode
  manager.port = port
  manager.sessions = new Map([['s1', { id: 's1', targetId: 't1', url: 'https://example.com/' }]])
  manager.watchedSessionId = 's1'
  manager.cdp = {
    closed: false,
    close() {
      this.closed = true
    },
  }
  manager.onEvent = (event) => events.push(event)
  manager.recoverHeadless = async () => {}
  return { manager, events }
}

/** Replace `fetch` for one call so the probe answers deterministically. */
async function withFetch(behaviour, run) {
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    if (behaviour === 'throw') throw new Error('ECONNREFUSED')
    return { ok: behaviour === 'ok' }
  }
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

test('a live DevTools endpoint after exit is a handover, not a death', async () => {
  const { manager, events } = managerWith()
  await withFetch('ok', () => manager.settleExit({ wasHeaded: true, entries: [], deliberate: false }))
  assert.equal(manager.handedOver, true, 'the flag cdp.onClose reads must be set')
  assert.equal(manager.chrome, undefined, 'the spawned pid is gone')
  assert.notEqual(manager.cdp, undefined, 'the live browser keeps its wire')
  assert.equal(manager.sessions.size, 1, 'the session must survive the handover')
  assert.equal(events.length, 0, 'a handover is not a stop')
})

test('a dead endpoint is a real exit', async () => {
  const { manager, events } = managerWith()
  await withFetch('throw', () => manager.settleExit({ wasHeaded: true, entries: [], deliberate: false }))
  assert.notEqual(manager.handedOver, true)
  assert.equal(manager.cdp, undefined)
  assert.equal(manager.sessions.size, 0)
  assert.equal(events[0].type, 'browser-stopped')
  assert.equal(events[0].windowClosed, true)
})

test('a deliberate stop never probes and always tears down', async () => {
  const { manager, events } = managerWith()
  // fetch would answer "alive"; a deliberate stop must not care.
  await withFetch('ok', () => manager.settleExit({ wasHeaded: true, entries: [], deliberate: true }))
  assert.notEqual(manager.handedOver, true)
  assert.equal(manager.cdp, undefined)
  assert.equal(manager.sessions.size, 0)
  assert.equal(events[0].type, 'browser-stopped')
  assert.equal(events[0].windowClosed, false, 'a deliberate stop is not a window close')
})

test('devToolsAlive is false when no port was recorded', async () => {
  const { manager } = managerWith({ port: null })
  assert.equal(await manager.devToolsAlive(), false)
})

test('devToolsAlive swallows a refused connection', async () => {
  const { manager } = managerWith()
  assert.equal(await withFetch('throw', () => manager.devToolsAlive()), false)
})

test('a headless exit does not report a closed window', async () => {
  const { manager, events } = managerWith({ mode: 'headless' })
  await withFetch('throw', () => manager.settleExit({ wasHeaded: false, entries: [], deliberate: false }))
  assert.equal(events[0].windowClosed, false)
})

test('a deliberate stop after a handover is not a window close', async () => {
  // The hard case: a handover left `handedOver` set, then someone calls stop().
  // Our own socket close must not be mistaken for the browser dying, or a stop
  // reports "the window was closed" and starts a headless fallback on top of the
  // shutdown that is already running.
  const { manager, events } = managerWith()
  manager.sessions.get('s1').page = { close: async () => {} }
  manager.handedOver = true
  manager.chrome = undefined
  let closeHandler
  manager.cdp = {
    closed: false,
    send: async () => {
      // The browser accepts Browser.close and then hangs up.
      closeHandler?.()
    },
    onClose: (handler) => {
      closeHandler = handler
    },
    close: () => {},
  }
  let recovered = 0
  manager.recoverHeadless = async () => {
    recovered += 1
  }
  await manager.stopNow()
  assert.equal(
    events.filter((event) => event.type === 'browser-stopped').length,
    1,
    'exactly one stop event, the one stopNow emits itself',
  )
  assert.equal(
    events.some((event) => event.windowClosed === true),
    false,
    'a deliberate stop must not report a closed window',
  )
  assert.equal(recovered, 0, 'a deliberate stop must not fall back to headless')
})
