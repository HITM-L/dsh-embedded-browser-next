/**
 * Guards for the idle shutdown.
 *
 * The rule was bought with a live symptom: ten minutes after the last tool call the
 * browser stopped, `stop()` cleared every session, the panel read "this session has
 * no tab", unmounted the guest — and the page the human was looking at simply
 * disappeared. Watching is using; the sweep must not run underneath a watcher.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { BrowserManager } = await import('../lib/browser.js')

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

/** A manager with nothing running, so only the timer logic is under test. */
function makeManager() {
  const manager = new BrowserManager({
    config: { idleShutdownMinutes: 10 },
    logger: quiet,
    onEvent() {},
  })
  let stops = 0
  manager.stop = async () => {
    stops += 1
  }
  return { manager, stops: () => stops }
}

test('a watched browser is never swept away', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, stops } = makeManager()
  manager.watchGuard = () => true
  manager.lastUsedAt = Date.now() - 30 * 60_000

  manager.scheduleIdleShutdown()
  t.mock.timers.tick(5 * 60_000)
  t.mock.timers.tick(5 * 60_000)

  assert.equal(stops(), 0, 'a panel socket being open means somebody is looking')
  // Being watched counts as use, so the guard pushes `lastUsedAt` forward each tick;
  // the sweep may only resume once that has aged out again.
  manager.watchGuard = () => false
  manager.lastUsedAt = Date.now() - 30 * 60_000
  t.mock.timers.tick(5 * 60_000)
  assert.equal(stops(), 1, 'and the sweep resumes as soon as the panel is gone')
})

test('an unwatched browser still shuts down', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, stops } = makeManager()
  manager.lastUsedAt = Date.now() - 30 * 60_000

  manager.scheduleIdleShutdown()
  t.mock.timers.tick(5 * 60_000)

  assert.equal(stops(), 1, 'nobody is watching, so reclaiming the process is correct')
})
