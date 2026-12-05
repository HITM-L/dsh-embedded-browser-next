/**
 * The panel's HTTP routes.
 *
 * The live channel's whole failure mode lives here: the panel cannot trust
 * `location`, so each `/state` answer advertises the origin the caller already
 * reached. If that inference is wrong the socket dies with code 1006 and nothing
 * appears in any host log — so it is pinned here instead of discovered later.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { BASE_PATH, makeRoutes, makeUpgradeRoute } from '../lib/routes.js'

const VERSION = '0.3.6'

function makeDeps(overrides = {}) {
  const calls = []
  const manager = {
    status: async () => ({ running: true, mode: 'headless', sessions: 2 }),
    listSessions: () => [{ id: 'a' }, { id: 'b' }],
    ensureSession: async (id, options) => calls.push(['ensureSession', id, options]),
    closeSession: async (id) => {
      calls.push(['closeSession', id])
      return true
    },
    executable: '/usr/bin/chrome',
    mode: 'headless',
    profileDir: () => '/tmp/profile',
  }
  const human = {
    snapshot: () => null,
    snapshotAll: () => [],
    cancel: (id) => calls.push(['cancel', id]),
    done: (id) => id === 'ok',
  }
  const hub = {
    connections: new Map(),
    connectionsFor: () => [],
    framesDropped: 0,
    watched: null,
    pollers: new Set(),
    pushState: async () => {},
    sync: async () => {},
  }
  const connection = { requestRejection: () => undefined }
  return { deps: { connection, manager, human, hub, version: VERSION, ...overrides }, calls }
}

function makeReq({ method = 'GET', url = '', headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url
  req.headers = headers
  return req
}

function makeRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    res: {
      writeHead(status, headers) {
        out.status = status
        Object.assign(out.headers, headers ?? {})
      },
      end(chunk) {
        out.body = chunk === undefined ? '' : String(chunk)
      },
    },
  }
}

async function hit(routes, path, options = {}) {
  const route = routes.find((entry) => entry.path === path)
  assert.ok(route, `route ${path} must exist`)
  const { res, out } = makeRes()
  await route.handler(makeReq(options), res)
  const isJson = String(out.headers['content-type'] ?? '').startsWith('application/json')
  return {
    status: out.status,
    headers: out.headers,
    text: out.body,
    json: isJson && out.body !== '' ? JSON.parse(out.body) : undefined,
  }
}

test('/state advertises the origin the request actually reached', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/state`, {
    url: `${BASE_PATH}/state?session=s1`,
    headers: { host: '127.0.0.1:54857' },
  })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.streamBaseUrl, 'http://127.0.0.1:54857')
  assert.equal(answer.json.version, VERSION)
})

test('/state honours a forwarded https scheme', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/state`, {
    headers: { host: 'example.test', 'x-forwarded-proto': 'https' },
  })
  assert.equal(answer.json.streamBaseUrl, 'https://example.test')
})

test('a forwarded proto list keeps only the first hop', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/state`, {
    headers: { host: 'example.test', 'x-forwarded-proto': 'https, http' },
  })
  assert.equal(answer.json.streamBaseUrl, 'https://example.test')
})

test('/state without a Host header advertises nothing rather than a guess', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/state`, { headers: {} })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.streamBaseUrl, undefined)
})

test('/sessions lists the browser sessions and the pending hand-overs', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/sessions`, { headers: { host: 'h' } })
  assert.equal(answer.status, 200)
  assert.deepEqual(answer.json.sessions, [{ id: 'a' }, { id: 'b' }])
  assert.deepEqual(answer.json.pending, [])
  assert.equal(answer.json.streamBaseUrl, 'http://h')
})

test('an unauthenticated request is answered before the handler runs', async () => {
  const { deps } = makeDeps({ connection: { requestRejection: () => 401 } })
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/state`, { headers: { host: 'h' } })
  assert.equal(answer.status, 401)
  assert.equal(answer.json, undefined)
  assert.equal(answer.text, 'unauthorized')
})

test('a forbidden request gets 403, not 401', async () => {
  const { deps } = makeDeps({ connection: { requestRejection: () => 403 } })
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/sessions`, { headers: { host: 'h' } })
  assert.equal(answer.status, 403)
  assert.equal(answer.text, 'forbidden')
})

test('non-GET on a read route is 405, not a silent success', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  assert.equal((await hit(routes, `${BASE_PATH}/state`, { method: 'POST' })).status, 405)
  assert.equal((await hit(routes, `${BASE_PATH}/sessions`, { method: 'DELETE' })).status, 405)
})

test('/open requires a session id', async () => {
  const { deps, calls } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/open`, { method: 'POST', body: {} })
  assert.equal(answer.status, 400)
  assert.equal(calls.length, 0)
})

test('/open accepts the session id from the body and ensures the page', async () => {
  const { deps, calls } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/open`, {
    method: 'POST',
    body: { sessionId: 'session-1', label: 'demo' },
  })
  assert.equal(answer.status, 200)
  assert.deepEqual(calls[0], ['ensureSession', 'session-1', { label: 'demo' }])
})

test('/close cancels a pending hand-over before closing the page', async () => {
  const { deps, calls } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/close`, { method: 'POST', body: { sessionId: 'session-1' } })
  assert.equal(answer.status, 200)
  assert.deepEqual(calls, [['cancel', 'session-1'], ['closeSession', 'session-1']])
})

test('/human-done reports 409 when the request was already settled', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  assert.equal((await hit(routes, `${BASE_PATH}/human-done`, { method: 'POST', body: { id: 'ok' } })).status, 200)
  assert.equal((await hit(routes, `${BASE_PATH}/human-done`, { method: 'POST', body: { id: 'stale' } })).status, 409)
})

test('/health reports what the manager resolved, never a guess', async () => {
  const { deps } = makeDeps()
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/health`)
  assert.equal(answer.status, 200)
  assert.equal(answer.json.ok, true)
  assert.equal(answer.json.executable, '/usr/bin/chrome')
  assert.equal(answer.json.profileDir, '/tmp/profile')
})

test('/open-external hands the address to the system browser', async () => {
  const seen = []
  const { deps } = makeDeps({
    openExternal: async (url) => {
      seen.push(url)
      return url
    },
  })
  const routes = makeRoutes(deps)
  const answer = await hit(routes, `${BASE_PATH}/open-external`, {
    method: 'POST',
    body: { url: 'https://example.test/page' },
  })
  assert.equal(answer.status, 200)
  assert.deepEqual(seen, ['https://example.test/page'])
  assert.equal(answer.json.ok, true)
})

test('/open-external is POST-only and forwards a refusal as its own status', async () => {
  const refuse = async () => {
    const error = new Error('cannot open file: in a browser')
    error.status = 400
    throw error
  }
  const { deps } = makeDeps({ openExternal: refuse })
  const routes = makeRoutes(deps)
  assert.equal((await hit(routes, `${BASE_PATH}/open-external`)).status, 405)
  const answer = await hit(routes, `${BASE_PATH}/open-external`, { method: 'POST', body: { url: 'file:///x' } })
  assert.equal(answer.status, 400)
  assert.match(answer.json.error, /file:/)
})

test('the upgrade route exists and is namespaced', () => {
  const { deps } = makeDeps()
  const upgrade = makeUpgradeRoute(deps)
  assert.equal(upgrade.path, `${BASE_PATH}/stream`)
  assert.equal(typeof upgrade.handler, 'function')
})

test('/restore-panel hands the page back through the router', async () => {
  const seen = []
  const { deps } = makeDeps({
    restorePanel: async (sessionId) => {
      seen.push(sessionId)
      return { ok: true, restarted: true, url: 'https://x.test/page' }
    },
  })
  const routes = makeRoutes(deps)
  assert.equal((await hit(routes, `${BASE_PATH}/restore-panel`)).status, 405)
  const answer = await hit(routes, `${BASE_PATH}/restore-panel`, { method: 'POST', body: { sessionId: 's' } })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.restarted, true)
  assert.deepEqual(seen, ['s'])
})

test('/restore-panel needs a session id and a wired router', async () => {
  const routes = makeRoutes(makeDeps({ restorePanel: async () => ({ ok: true }) }).deps)
  const missing = await hit(routes, `${BASE_PATH}/restore-panel`, { method: 'POST', body: {} })
  assert.equal(missing.status, 500)
  assert.match(missing.json.error, /sessionId/)
  const unwired = await hit(makeRoutes(makeDeps().deps), `${BASE_PATH}/restore-panel`, { method: 'POST', body: { sessionId: 's' } })
  assert.equal(unwired.status, 500)
  assert.match(unwired.json.error, /not wired/)
})

test('/open-window goes through the router, never straight to the manager', async () => {
  const seen = []
  const { deps } = makeDeps({
    openWindow: async (sessionId, options) => {
      seen.push([sessionId, options])
      return { ok: true, layer: 'window', url: options?.url ?? null, restarted: true }
    },
  })
  // The bare call is what left `hub.windowed` empty and the panel's guest in
  // place (measured 2026-11-29): the window existed, routing did not know.
  deps.manager.openWindow = () => {
    throw new Error('the route must not call manager.openWindow directly')
  }
  const routes = makeRoutes(deps)
  assert.equal((await hit(routes, `${BASE_PATH}/open-window`)).status, 405)
  const answer = await hit(routes, `${BASE_PATH}/open-window`, {
    method: 'POST',
    body: { sessionId: 's', url: 'https://x.test/page' },
  })
  assert.equal(answer.status, 200)
  assert.equal(answer.json.layer, 'window')
  assert.deepEqual(seen, [['s', { url: 'https://x.test/page' }]])
})

test('/open-window needs a session id and a wired router', async () => {
  const missing = await hit(makeRoutes(makeDeps().deps), `${BASE_PATH}/open-window`, { method: 'POST', body: {} })
  assert.equal(missing.status, 500)
  assert.match(missing.json.error, /sessionId/)
  const unwired = await hit(makeRoutes(makeDeps().deps), `${BASE_PATH}/open-window`, {
    method: 'POST',
    body: { sessionId: 's' },
  })
  assert.equal(unwired.status, 500)
  assert.match(unwired.json.error, /not wired/)
})
