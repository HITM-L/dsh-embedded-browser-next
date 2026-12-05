/**
 * The wiring between a panel's messages and the residency policy.
 *
 * Two mistakes lived here long enough to reach a real person:
 *
 * 1. `native` used to set `watching = false`, which made "a human is looking at
 *    this page" permanently false for every native panel — so the idle sweeper
 *    closed browsers that were on screen. The two questions ("am I a viewer of a
 *    pixel stream" and "is somebody looking") are separate and must stay separate.
 * 2. A panel that went away could not tell the agent, so the next tool call was
 *    answered by the *other* browser and looked like success. Now it leaves one
 *    notice behind.
 */
// The hub keeps a stream log for the maintainer; a test run must not append to
// the machine's real one.
process.env.DSH_BROWSER_STREAM_LOG = 'off'
import assert from 'node:assert/strict'
import test from 'node:test'
import { HumanBroker } from '../lib/human.js'

// Dynamic on purpose: the env has to be set before screencast.js resolves its log
// file, and a static import would be evaluated first — the run then appends to the
// machine's real stream log (measured: `guest ready sid=s1` lines after a test run).
process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { ScreencastHub } = await import('../lib/screencast.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** A hub wired to nothing: messages in, bookkeeping out. */
function makeHub() {
  const hub = new ScreencastHub({
    manager: {},
    logger: silent,
    viewport: { width: 1440, height: 900 },
    human: new HumanBroker({}),
  })
  // The picture pipeline is irrelevant here; only the bookkeeping is under test.
  hub.sync = async () => {}
  hub.pushState = async () => {}
  return hub
}

/** The smallest connection the hub's message handler touches. */
function connection(sessionId = 's1') {
  return { sessionId, closed: false, watching: false, native: false, sendJson() {} }
}

test('a native panel is not a viewer, but it can still report that someone is looking', async () => {
  const hub = makeHub()
  const wire = connection()

  await hub.handleMessage(wire, { type: 'native' })
  assert.equal(wire.native, true, 'it is a native guest')
  assert.equal(wire.watching, false, 'becoming native must not claim someone is watching')

  // The panel then says a person is on it. That must stick: residency reads it.
  await hub.handleMessage(wire, { type: 'focus' })
  assert.equal(wire.watching, true, 'native panels must be able to report focus')

  // And it must survive a later `native` re-announce (every reconnect sends one).
  await hub.handleMessage(wire, { type: 'native' })
  assert.equal(wire.watching, true, 'a reconnect must not clear the watching flag')
})

test('a slipped guest leaves one notice behind, and reading it clears it', async () => {
  const hub = makeHub()
  const wire = connection()

  await hub.handleMessage(wire, { type: 'guest-ready' })
  assert.equal(hub.guestAvailable('s1'), true)

  await hub.handleMessage(wire, { type: 'guest-gone' })
  assert.equal(hub.guestAvailable('s1'), false, 'tool calls must not be routed to a gone page')

  const lost = hub.takeLostPanel('s1')
  assert.equal(lost.reason, 'closed')
  assert.equal(hub.takeLostPanel('s1'), undefined, 'the notice is one-shot')
})

test('a reclaimed browser says so, so the agent can tell the human why', async () => {
  const hub = makeHub()
  const wire = connection()
  await hub.handleMessage(wire, { type: 'guest-ready' })

  // The sweeper marks the session before it asks the panel to let go.
  hub.reclaiming.add('s1')
  await hub.handleMessage(wire, { type: 'guest-gone' })
  assert.equal(hub.takeLostPanel('s1').reason, 'reclaimed')
})

test('a panel that comes back clears the notice before the agent ever sees it', async () => {
  const hub = makeHub()
  const wire = connection()
  await hub.handleMessage(wire, { type: 'guest-ready' })
  await hub.handleMessage(wire, { type: 'guest-gone' })
  assert.notEqual(hub.takeLostPanel, undefined)

  // Same conversation, tab reopened before the next tool call.
  hub.lostPanel.set('s1', { at: Date.now(), reason: 'closed' })
  await hub.handleMessage(wire, { type: 'guest-ready' })
  assert.equal(hub.lostPanel.has('s1'), false, 'returning cancels the notice')
})
