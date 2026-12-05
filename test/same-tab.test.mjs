/**
 * Guards for the same-tab link guard.
 *
 * Chrome streams only the front tab, and the panel renders exactly one. So a link
 * that opens its own tab is a dead end: the new tab takes the foreground, the
 * screencast of the tab the panel is showing stops, the picture freezes, and the
 * new tab cannot be seen or closed from the panel.
 *
 * This is not an edge case — it is one click away on most sites. Measured before
 * the guard: clicking a Bilibili video card left a frozen home page plus an orphan
 * video tab whose CDP answered `Page.enable failed: timeout`.
 *
 * What must not regress:
 *  - the guard is installed on every new tab, before the page is used
 *  - it survives navigations (registered as a new-document script, not a one-off)
 *  - it covers both ways a tab gets opened: `window.open` and `target="_blank"`
 *  - it leaves a URL-less `window.open()` alone, since a page may fill that popup
 *    itself and the guard cannot guess what it would become
 *  - `javascript:` links are not navigated to
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const browserSource = readFileSync(new URL('../lib/browser.js', import.meta.url), 'utf8')

/** The guard's body, from its definition. */
function guardBody() {
  const start = browserSource.indexOf('async installLinkGuard(page) {')
  assert.ok(start > 0, 'installLinkGuard must exist')
  return browserSource.slice(start, start + 3000)
}

test('the guard is installed when a session tab is created', () => {
  const create = browserSource.slice(browserSource.indexOf('async ensureSession('))
  const body = create.slice(0, 1800)
  assert.match(body, /await this\.installLinkGuard\(page\)/, 'every new tab gets the guard')
  // Before the tab is used, so no early click can slip through.
  const guardAt = body.indexOf('installLinkGuard')
  const activateAt = body.indexOf('cdp.activate')
  assert.ok(guardAt > 0 && activateAt > guardAt, 'the guard goes on before the tab is activated')
})

test('the guard survives navigation instead of applying once', () => {
  const body = guardBody()
  assert.match(body, /Page\.addScriptToEvaluateOnNewDocument/, 'it must re-arm on every new document')
  assert.match(body, /Runtime\.evaluate/, 'and apply to the document already open')
  // The registration has to come first: the other order leaves the current
  // document unguarded for as long as it lives.
  const registerAt = body.indexOf('addScriptToEvaluateOnNewDocument')
  const evaluateAt = body.indexOf('Runtime.evaluate')
  assert.ok(registerAt > 0 && evaluateAt > registerAt, 'register before evaluating')
})

test('both ways of opening a tab are covered', () => {
  const body = guardBody()
  assert.match(body, /window\.open = function/, 'window.open is wrapped')
  assert.match(body, /target !== '_blank'/, 'target=_blank anchors are intercepted')
  // The attribute is rewritten, not the click cancelled: cancelling the default
  // action was measured to still create the target on the CDP input path.
  assert.match(body, /anchor\.target = '_self'/, 'the attribute must be rewritten before the default action')
  assert.doesNotMatch(body, /event\.preventDefault\(\)/, 'preventDefault alone was not enough and must not come back')
})

test('a URL-less window.open is left alone', () => {
  // A page that opens a blank popup intends to fill it in itself; navigating in
  // place to nothing would break it for no gain.
  const body = guardBody()
  assert.match(body, /url === undefined \|\| url === null \|\| url === ''/, 'a blank open falls through to the native one')
  assert.match(body, /return nativeOpen\.call/, 'and actually reaches the native implementation')
})

test('only real navigations have their target rewritten', () => {
  // A `javascript:` href in a rewritten anchor would execute in this tab instead
  // of the new one, which is a different thing; those are left alone.
  assert.match(guardBody(), /\^\(https\?\|file\):/, 'only http(s)/file hrefs are rewritten')
})

test('the guard is idempotent', () => {
  // The script runs both as a new-document script and as a one-off evaluate, so
  // on a later navigation it can execute twice.
  assert.match(guardBody(), /__dshSameTabGuard === true\) return/, 'a second run must do nothing')
})
