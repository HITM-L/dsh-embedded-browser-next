/**
 * Guards for two failure modes that are invisible from the outside.
 *
 * **1. The stall watchdog must not fight a still page.**
 * `Page.startScreencast` is change-driven: a page that is sitting still emits no
 * frames at all, which by frame timing alone is indistinguishable from a frozen
 * pipeline. The watchdog used to restart the stream every 8 s of quiet, forever
 * — 384 times in one morning — tearing down and rebuilding the CDP screencast
 * each time and eventually taking the whole wire with it. A stall is only
 * meaningful when something was *asked* to change the picture.
 *
 * **2. A closed CDP wire must not be cached.**
 * Edge can drop the DevTools socket while the process keeps running. The old
 * code kept the dead handle, so every later command rejected with
 * `cdp: connection is closed` and nothing ever recovered, because a healthy
 * Chrome never fires `exit`. The panel just showed「连不上」with no cause.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const screencast = read('screencast.js')
const browser = read('browser.js')
const cdp = read('cdp.js')

/** The body of `checkStreamHealth`, from its definition (not its call site). */
function healthBody() {
  const start = screencast.indexOf('checkStreamHealth() {')
  assert.ok(start > 0, 'checkStreamHealth must exist')
  return screencast.slice(start, start + 1600)
}

test('the stall watchdog waits for recent input before judging a stall', () => {
  // A still page is not a stall; only "input got no frame in reply" is.
  assert.match(healthBody(), /lastFrameAt >= health\.lastInputAt/, 'the judgement compares the two timestamps')
  assert.match(healthBody(), /lastInputAt/, 'the judgement must consult input activity')
})

test('input activity is recorded where input is handled', () => {
  const input = screencast.slice(screencast.indexOf("if (message.type !== 'input') return"))
  assert.match(input.slice(0, 900), /lastInputAt = Date\.now\(\)/)
  // Only inputs expected to repaint may arm the watchdog: a bare mousemove
  // over a still page changes nothing.
  assert.match(input.slice(0, 900), /kind !== 'mouse' \|\| input\.event !== 'move'/)
})

test('the watchdog state lives on the hub, not on the stream object', () => {
  // `startStream()` builds a new stream on every (re)start. Keeping the gate and
  // the input time there meant each restart reset the backoff to 8 s and made
  // `lastInputAt` look brand new — the watchdog then restarted an idle page every
  // ten seconds forever, while its own log claimed "next check in 16s".
  assert.match(screencast, /healthOf\(sessionId\)/, 'the hub must own per-session watchdog state')
  assert.match(screencast, /this\.health = new Map\(\)/)
  assert.doesNotMatch(screencast, /stream\.stallGate/, 'the gate must not live on the stream')
  assert.doesNotMatch(screencast, /stream\.lastInputAt/, 'the input time must not live on the stream')
})

test('the stall gate backs off instead of firing at a fixed rate', () => {
  const health = healthBody()
  assert.match(health, /health\.gate\s*=\s*Math\.min\(/, 'repeated fruitless restarts must space out')
  assert.match(health, /STALL_MAX_MS/, 'the backoff needs a ceiling so a real freeze still heals')
})

test('an arriving frame resets the stall gate', () => {
  const frame = screencast.slice(screencast.indexOf('async onFrame('))
  assert.match(frame.slice(0, 1200), /gate = STALL_BASE_MS/)
})

test('a settle-after-scroll is never treated as a stall', () => {
  // The guard must run before the restart: if a frame arrived after the last
  // input, the page simply settled and the stream is healthy.
  const health = healthBody()
  const guardAt = health.indexOf('lastFrameAt >= health.lastInputAt')
  const warnAt = health.indexOf('logger?.warn')
  assert.ok(guardAt > 0 && warnAt > guardAt, 'the frame-vs-input comparison must run before the restart')
  // And the old elapsed-time judgement must be gone: it restarted live streams
  // roughly eight seconds after every single interaction.
  assert.doesNotMatch(health, /now - health\.lastFrameAt < health\.gate/)
})

test('a closed wire is detected rather than cached', () => {
  assert.match(cdp, /get closed\(\)/, 'Cdp must expose whether its wire died')
  const ensure = browser.slice(browser.indexOf('async ensureBrowser()')).slice(0, 700)
  assert.match(ensure, /this\.cdp\.closed/, 'ensureBrowser must not reuse a closed connection')
  assert.match(ensure, /await this\.stop\(\)/, 'recovery is a clean restart, not a retry on a dead socket')
})
