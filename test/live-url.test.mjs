/**
 * Regression tests for the address the live `<img>` points at.
 *
 * This is a source-level test on purpose. The defect it guards against is
 * invisible in unit tests, produces a correct-looking URL, and only shows up as
 * a blank panel after a host restart:
 *
 *   The desktop shell serves the panel from `dsh-app://app` and forwards every
 *   other `/api/*` path to the Host while injecting the authenticated cookie.
 *   An **absolute** `http://127.0.0.1:<port>/api/...` image URL leaves that
 *   forwarding path, reaches the Host directly, and the Host's trust fence sees
 *   `Sec-Fetch-Site: cross-site` and answers **403** before authentication is
 *   consulted. The WebSocket survives because it is dialled from JS against the
 *   advertised origin, which is why the identical mistake is fatal for `<img>`
 *   and harmless for the socket.
 *
 * So: the MJPEG URL must stay relative, and a broken stream must back off.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** The one line that assigns the live image URL. */
function liveUrlLine() {
  const line = source
    .split('\n')
    .find((candidate) => candidate.includes('setLiveUrl(`') && candidate.includes('MJPEG_PATH'))
  assert.ok(line, 'client.js must build the live URL from MJPEG_PATH')
  return line
}

test('the live image URL is relative, never an absolute http origin', () => {
  const line = liveUrlLine()
  assert.doesNotMatch(line, /https?:\/\//, 'an absolute origin would be judged cross-site and rejected with 403')
  assert.doesNotMatch(line, /streamBase/, 'streamBase is the WebSocket origin; an <img> must not use it')
  assert.match(line, /setLiveUrl\(`\$\{MJPEG_PATH\}/, 'the URL must start at the path, so the shell can forward it')
})

test('the live image never opts into a credentialed CORS request', () => {
  // `crossOrigin` would add an Origin header and still leave the request
  // cross-site, so it cannot fix the rejection — it only makes the failure
  // harder to read. Guard against someone "fixing" it that way again.
  const imgBlock = source.slice(source.indexOf("className: 'deb-live'"), source.indexOf("className: 'deb-live'") + 600)
  assert.doesNotMatch(imgBlock, /crossOrigin/)
})

test('a broken stream backs off instead of retrying at a fixed rate', () => {
  const block = source.slice(source.indexOf('const reconnectLive'), source.indexOf('const reconnectLive') + 500)
  assert.match(block, /liveFailures/, 'a flat retry turns one rejection into a request per second')
  assert.match(block, /\*\*/, 'the delay must grow, not stay constant')
  assert.match(block, /Math\.min/, 'the delay must be capped so a long outage still recovers')
})

test('a frame is proven by naturalWidth, because a multipart image never fires load', () => {
  assert.match(source, /naturalWidth/, 'waiting for `load` on a replacement stream leaves the panel blank forever')
  assert.match(source, /setHasFrame\(true\)/)
})

test('the image error path is wired, so a rejected stream is retried rather than frozen', () => {
  const imgBlock = source.slice(source.indexOf("className: 'deb-live'"), source.indexOf("className: 'deb-live'") + 600)
  assert.match(imgBlock, /onError: reconnectLive/)
})
