/**
 * Guards for the adaptive frame profile — the feature that trades sharpness for
 * hand-following *while the picture moves*.
 *
 * The premise is measured, not assumed (`test/integration/dynamic-profile.mjs`):
 * on the same page a 1151×719 q88 frame is 38 KB and a 634×396 q55 frame is 9 KB,
 * i.e. four times less work for the transport and the panel's decoder. CDP cannot
 * change the parameters of a running screencast (`startScreencast` answers
 * "Screencast is already active"), so a swap is `stop` + `start`, measured at
 * 3–61 ms — one frame at worst, no black flash.
 *
 * What must not regress:
 *  - hovering never coarsens the picture (a bare pointer move repaints nothing)
 *  - a swap never thrashes CDP (one swap per gesture, not per wheel notch)
 *  - a stopped stream never keeps a pending swap alive
 *  - the backlog gate follows the frames actually flowing, because "three frames
 *    behind" is what a person feels and one frame is 8 KB or 350 KB depending on
 *    the page
 *  - the frame is acknowledged before it is fanned out: Chrome does not capture
 *    the next one until the current one is acked
 *  - a multipart part leaves as one write, never as five pieces that could be
 *    flushed mid-image
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// Keep the tests from appending to the real diagnostic log.
process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { ScreencastHub } = await import('../lib/screencast.js')

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const screencast = read('screencast.js')
const mjpeg = read('mjpeg.js')

/** A hub with the smallest manager that lets `swapProfile` reach a fake page. */
function makeHub(overrides = {}) {
  return new ScreencastHub({
    manager: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    viewport: { width: 1440, height: 900 },
    renderScale: 1,
    maxWidth: 1151,
    maxHeight: 1151 * (900 / 1151),
    quality: 85,
    human: { snapshot: () => ({}) },
    ...overrides,
  })
}

/** Attach a fake running stream and record every CDP command it receives. */
function attachFakeStream(hub, sessionId = 's1') {
  const sent = []
  hub.stream = { sessionId, page: { send: async (method, params) => { sent.push({ method, params }) } }, detach: [] }
  return sent
}

test('the fast profile is smaller and coarser, and keeps the sharp aspect', () => {
  const hub = makeHub()
  const sharp = hub.streamParams('sharp')
  const fast = hub.streamParams('fast')
  assert.equal(sharp.quality, 85, 'sharp keeps the configured quality')
  assert.equal(sharp.maxWidth, 1151)
  assert.equal(fast.quality, 50, 'fast uses its own quality')
  // 0.55 of the edge, which is ~30% of the pixels: the measured 38 KB → 9 KB.
  assert.equal(fast.maxWidth, Math.round(1151 * 0.55))
  // Both profiles must keep the ceiling's aspect, or the panel would letterbox
  // instead of filling, and every pointer coordinate would be mapped wrong.
  const sharpRatio = sharp.maxWidth / sharp.maxHeight
  const fastRatio = fast.maxWidth / fast.maxHeight
  assert.ok(Math.abs(sharpRatio - fastRatio) < 0.01, 'the two profiles must have the same aspect')
})

test('the profiles have a floor so a tiny panel still gets a usable picture', () => {
  const hub = makeHub({ maxWidth: 400, maxHeight: 300 })
  const fast = hub.streamParams('fast')
  assert.ok(fast.maxWidth >= 320, 'a ceiling width never shrinks below 320')
  assert.ok(fast.maxHeight >= 240, 'a ceiling height never shrinks below 240')
})

test('a fresh stream starts sharp, whatever the previous gesture left behind', () => {
  // A gesture that ended while the panel was closing must not make the next panel
  // open visibly soft, so `startStream` resets the profile rather than inheriting.
  const start = screencast.slice(screencast.indexOf('async startStream('))
  const body = start.slice(0, 2200)
  assert.match(body, /this\.profile = 'sharp'/, 'a new stream resets the profile')
  assert.match(body, /Page\.startScreencast', this\.streamParams\(\)/, 'the stream starts from the profile params')
})

test('a swap is stop + start, and only touches a stream that is still live', async () => {
  const hub = makeHub()
  const sent = attachFakeStream(hub)
  await hub.swapProfile('fast')
  const methods = sent.map((entry) => entry.method)
  assert.deepEqual(methods, ['Page.stopScreencast', 'Page.startScreencast'], 'one stop, one start')
  const started = sent[1].params
  assert.equal(started.quality, 50)
  assert.equal(started.maxWidth, Math.round(1151 * 0.55))
  assert.equal(started.format, 'jpeg')
  assert.equal(hub.profile, 'fast')
})

test('a swap that was queued behind a session switch does nothing', async () => {
  // `sync()` and `swapProfile` share `streamTask`. If the stream was replaced or
  // stopped while the swap waited, restarting the *old* page would resurrect a
  // screencast on a tab the panel is no longer looking at — and the later
  // `startScreencast` for the new tab would then answer "already active".
  const hub = makeHub()
  const sent = attachFakeStream(hub, 'old')
  const queued = hub.swapProfile('fast')
  hub.stream = { sessionId: 'new', page: { send: async () => {} }, detach: [] }
  await queued
  assert.deepEqual(sent, [], 'the stale swap must not touch the replaced stream')
})

test('one gesture costs one swap, and the picture sharpens again after it stops', async () => {
  const hub = makeHub()
  const sent = attachFakeStream(hub)
  // A wheel gesture: many inputs inside a few hundred ms.
  for (let i = 0; i < 8; i += 1) hub.noteActivity()
  await hub.streamTask
  const starts = sent.filter((entry) => entry.method === 'Page.startScreencast')
  assert.equal(starts.length, 1, 'eight inputs must not mean eight swaps')
  assert.equal(starts[0].params.quality, 50, 'the gesture runs in the fast profile')
  // The idle walk is armed, not already fired.
  assert.notEqual(hub.profileTimer, undefined, 'a timer must be waiting to sharpen the picture')
  clearTimeout(hub.profileTimer)
})

test('one isolated click never pays for a swap', async () => {
  // A swap costs 3–61 ms; one click's worth of transfer it saves is the same
  // order. Measured p50 was 18–24 ms sharp against 20–28 ms adaptive, so a
  // single click must stay sharp — only a *continuous* gesture switches.
  const hub = makeHub()
  const sent = attachFakeStream(hub)
  hub.noteActivity()
  await hub.streamTask
  assert.deepEqual(sent, [], 'the first input of a gesture only records the time')
  assert.equal(hub.profile, 'sharp')
  clearTimeout(hub.profileTimer)
})

test('a swap the wire swallows is rolled back instead of believed', async () => {
  const hub = makeHub()
  hub.stream = {
    sessionId: 's1',
    detach: [],
    page: {
      send: async (method) => {
        if (method === 'Page.startScreencast') throw new Error('cdp timeout')
      },
    },
  }
  await hub.swapProfile('fast')
  assert.equal(hub.profile, 'sharp', 'the hub must not advertise a profile the page is not streaming')
})

test('a swap can never hold the input path hostage', () => {
  // The CDP default timeout is 30 s and the wire is shared with every input
  // command: one swap that never answers blocks the next wheel event for half a
  // minute. A swap is an improvement, so it gets a budget and gives up.
  assert.match(screencast, /SWAP_TIMEOUT_MS = 1500/)
  const swap = screencast.slice(screencast.indexOf('async swapProfile('))
  const body = swap.slice(0, 2600)
  assert.match(body, /Page\.stopScreencast', undefined, undefined, SWAP_TIMEOUT_MS/, 'the stop half is budgeted')
  assert.match(body, /Page\.startScreencast', params, undefined, SWAP_TIMEOUT_MS/, 'and so is the start half')
  assert.match(body, /this\.profile = previous/, 'a failed swap rolls back')
})

test('input while no stream is running changes nothing', async () => {
  const hub = makeHub()
  hub.noteActivity()
  assert.equal(hub.profile, 'sharp', 'there is no pipe to coarsen')
  assert.equal(hub.profileTimer, undefined, 'and no timer left running')
  await hub.streamTask
})

test('the backlog gate is measured in frames, not in bytes', () => {
  const hub = makeHub()
  // A mostly-text page: ~46 KB a frame. Three frames of slack.
  hub.observeFrameBytes(46 * 1024)
  for (let i = 0; i < 20; i += 1) hub.observeFrameBytes(46 * 1024)
  const textLimit = hub.bufferedLimit(46 * 1024)
  assert.ok(textLimit >= 46 * 1024 * 3, `a text page must hold three frames (got ${textLimit})`)
  // A video-heavy page: ~350 KB a frame. The same three frames — a fixed 1 MB
  // gate would have been three frames there and twenty-two here.
  const video = makeHub()
  for (let i = 0; i < 20; i += 1) video.observeFrameBytes(350 * 1024)
  const videoLimit = video.bufferedLimit(350 * 1024)
  assert.ok(videoLimit <= 1024 * 1024, `the gate never exceeds a megabyte (got ${videoLimit})`)
  assert.ok(videoLimit >= 350 * 1024 * 2, `a video page still holds a couple of frames (got ${videoLimit})`)
})

test('a single oversized first frame cannot trip the gate by itself', () => {
  const hub = makeHub()
  const limit = hub.bufferedLimit(2 * 1024 * 1024)
  assert.ok(limit <= 1024 * 1024, 'a huge frame still respects the hard ceiling')
  assert.ok(limit >= 128 * 1024, 'and never collapses to zero')
})

test('a frame is acknowledged before it is fanned out', () => {
  // Chrome does not capture the next frame until the current one is acked, so
  // fanning out first puts every viewer's socket writes in front of the capture
  // of the next frame — on the one path that decides how quickly the picture
  // follows the hand.
  const frame = screencast.slice(screencast.indexOf('async onFrame('))
  const body = frame.slice(0, 2800)
  const ackAt = body.indexOf('Page.screencastFrameAck')
  const fanAt = body.indexOf('connection.sendBinary')
  assert.ok(ackAt > 0 && fanAt > ackAt, 'the ack must come before the fan-out')
})

test('the fan-out drops frames past the gate instead of queueing them', () => {
  const frame = screencast.slice(screencast.indexOf('async onFrame('))
  assert.match(frame.slice(0, 2800), /bufferedLimit\(payload\.length\)/, 'the gate is per frame')
  assert.match(frame.slice(0, 2800), /framesDropped \+= 1/, 'a frame over the gate is dropped, not queued')
})

test('hovering never coarsens the picture', () => {
  // Same event set as the stall watchdog, and for the same reason: a bare
  // `mouseMoved` over a still page repaints nothing.
  const input = screencast.slice(screencast.indexOf("if (message.type !== 'input') return"))
  const head = input.slice(0, 1400)
  assert.match(head, /input\.event !== 'move' \|\| Boolean\(input\.buttons\)/, 'a drag does count, a hover does not')
  assert.match(head, /this\.noteActivity\(\)/, 'activity drives the profile')
})

test('a stopped stream leaves no pending swap behind', () => {
  const stop = screencast.slice(screencast.indexOf('async stopStream('))
  const body = stop.slice(0, 700)
  assert.match(body, /clearTimeout\(this\.profileTimer\)/, 'the idle walk is cancelled with the stream')
  assert.match(body, /this\.profile = 'sharp'/, 'and the next stream starts sharp')
})

test('the whole feature is switchable off, and off means the old behaviour', async () => {
  const hub = makeHub({ adaptive: false })
  const sent = attachFakeStream(hub)
  for (let i = 0; i < 5; i += 1) hub.noteActivity()
  await hub.swapProfile('fast')
  assert.deepEqual(sent, [], 'with adaptive off, no swap ever reaches CDP')
  assert.equal(hub.profile, 'sharp')
  assert.equal(hub.profileTimer, undefined, 'and nothing is scheduled')
})

test('a multipart part is written as one corked image', () => {
  assert.match(mjpeg, /cork\?\.\(\)/, 'the pieces are corked so they leave together')
  assert.match(mjpeg, /finally \{[\s\S]{0,120}uncork/, 'and uncorked even when a write fails')
  // The five writes are still the same five: cork does not rewrite the format.
  const write = mjpeg.slice(mjpeg.indexOf('sendBinary(buffer)'))
  assert.match(write, /Content-Length: \$\{buffer\.length\}/)
  assert.match(write, /this\.response\.write\(buffer\)/)
})

test('the frame-rate gate only engages while the viewer is behind', () => {
  // A backlog of zero means the viewer is keeping up: no limit at all, or
  // ordinary scrolling would be slowed for nothing.
  const hub = makeHub()
  assert.equal(hub.frameInterval(0), 0, 'an idle queue must not throttle')
  assert.equal(hub.frameInterval(-1), 0, 'nor a nonsensical one')

  // Any backlog means the next frame would queue behind undone work.
  hub.observeFrameBytes(200 * 1024)
  for (let i = 0; i < 20; i += 1) hub.observeFrameBytes(200 * 1024)
  assert.equal(hub.frameInterval(1024), 25, 'a light backlog limits to 40 fps')
  assert.equal(hub.frameInterval(200 * 1024 * 2), 50, 'a heavy backlog limits to 20 fps')
})

test('a frame is skipped while the viewer is still busy', async () => {
  // This is the video case: Chrome emits up to 54 fps at ~204 KB each, the <img>
  // cannot decode that fast, and the measured symptom was writableLength climbing
  // to 860 KB with 200+ dropped frames. Dropping after queueing cannot help — the
  // queue *is* the lag — so the source is slowed before sending.
  const hub = makeHub()
  hub.stream = { sessionId: 's1', detach: [], page: { send: async () => {} } }
  const sent = []
  const sink = {
    sessionId: 's1',
    bufferedAmount: 0,
    sendJson() {},
    sendBinary: (buffer) => sent.push(buffer),
    on() {},
    close() {},
  }
  hub.connections.add(sink)

  const frame = (fill) => ({
    data: Buffer.alloc(204 * 1024, fill).toString('base64'),
    sessionId: 'ack',
  })

  await hub.onFrame(frame(1), 's1')
  assert.equal(sent.length, 1, 'the first frame goes out at full speed')

  // The viewer has not consumed it yet.
  sink.bufferedAmount = 204 * 1024 * 2
  await hub.onFrame(frame(2), 's1')
  assert.equal(sent.length, 1, 'the next frame is held back instead of queued')
  assert.equal(hub.framesGated, 1, 'and the hold is counted separately from a drop')

  // Once the viewer catches up, full speed returns without any restart.
  sink.bufferedAmount = 0
  await hub.onFrame(frame(3), 's1')
  assert.equal(sent.length, 2, 'traffic resumes as soon as the queue drains')
})
