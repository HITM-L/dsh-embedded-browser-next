/**
 * Guards for the viewport height ceiling — the bug that made the panel look
 * broken on any feed.
 *
 * `fitPanelAspect` shapes the page's emulated viewport to the panel's aspect
 * ratio by keeping the width and stretching the **height**. A tall sidebar panel
 * therefore asked for a 1726 px viewport, and a site that loads more content on
 * scroll concluded one screen was plenty: document height came out equal to the
 * viewport, `maxScroll` was 0, the wheel had nothing to scroll, and the handler
 * that would have fetched the next batch never fired. Measured on Bilibili:
 * `innerH 1726 / docScrollH 1726 / maxScroll 0`, feed stuck on skeletons forever.
 *
 * The ceiling is the fix. It must exist, it must be configurable, and the frame
 * ceiling must follow the viewport that was *actually* applied rather than the
 * aspect the panel asked for — otherwise the clamp silently stretches every frame.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const { BrowserManager } = await import('../lib/browser.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const read = (name) => readFileSync(new URL(`../lib/${name}`, import.meta.url), 'utf8')
const browserSource = read('browser.js')
const screencastSource = read('screencast.js')

const make = (config = {}) => new BrowserManager({ config, logger: silent })

test('the shaped viewport never becomes a wall-sized screen', () => {
  assert.equal(make().maxFitHeight(), 1000, 'the default ceiling is just above a desktop viewport')
})

test('the ceiling is configurable for a site that still scrolls when taller', () => {
  assert.equal(make({ maxViewportHeight: 1600 }).maxFitHeight(), 1600)
  assert.equal(make({ maxViewportHeight: 1000 }).maxFitHeight(), 1000)
})

test('a nonsense ceiling falls back instead of collapsing the page', () => {
  // A height below any usable viewport (or a non-number) must not win: a 10 px
  // page is worse than a slightly-too-tall one.
  assert.equal(make({ maxViewportHeight: 10 }).maxFitHeight(), 1000)
  assert.equal(make({ maxViewportHeight: 'tall' }).maxFitHeight(), 1000)
  assert.equal(make({ maxViewportHeight: undefined }).maxFitHeight(), 1000)
  // And an absurd one is still bounded, so a typo cannot ask for 20000 px.
  assert.equal(make({ maxViewportHeight: 99999 }).maxFitHeight(), 4000)
})

test('fitViewport applies the ceiling rather than the raw aspect', () => {
  const body = browserSource.slice(browserSource.indexOf('async fitViewport('))
  const head = body.slice(0, 1200)
  assert.match(head, /this\.maxFitHeight\(\)/, 'the ceiling must come from the configured value')
  assert.match(head, /Math\.min\(ceiling, Math\.max\(400, wanted\)\)/, 'height is clamped into [400, ceiling]')
  assert.doesNotMatch(head, /Math\.min\(4000, Math\.max\(400, Math\.round\(width \/ numeric\)\)\)/, 'the old 4000 ceiling must be gone')
})

test('the frame ceiling follows the viewport that was actually applied', () => {
  // Dividing by the requested aspect would produce a 1726-tall frame for a page
  // that is now 1000 tall: every frame stretched, and every pointer coordinate
  // mapped through a ratio the page never had.
  const branch = screencastSource.slice(screencastSource.indexOf("if (message.type === 'viewport')"))
  const head = branch.slice(0, 2600)
  assert.match(head, /applied\.height \/ applied\.width/, 'the frame ratio comes from the applied viewport')
  assert.doesNotMatch(head, /Math\.round\(capped \/ message\.aspect\)/, 'the requested aspect must not size the frame')
})

test('a clamped viewport is reported as changed so the stream restarts', () => {
  // `restartStream()` is what makes a new ceiling take effect: `startScreencast`
  // fixes maxWidth/maxHeight for the whole session.
  const body = browserSource.slice(browserSource.indexOf('async fitViewport('))
  const head = body.slice(0, 1600)
  assert.match(head, /changed: true/, 'an applied shape reports a change')
  assert.match(head, /changed: false/, 'an unchanged shape reports no change, so no needless restart')
})
