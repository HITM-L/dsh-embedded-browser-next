/**
 * Guards for the panel's input path — specifically the one that broke.
 *
 * The wheel listener was attached natively to `canvasRef`, but with the `mjpeg`
 * transport the pixels are an `<img>` and `canvasRef` is only assigned in the
 * canvas branch. So the listener was never attached at all, and the wheel did
 * nothing while the page was scrollable the whole time. That was the
 * 「鼠标没法控制上下滑动」 report.
 *
 * Pointer events never had this problem because they are React props on whichever
 * element renders the pixels. The lesson: anything attached *natively* must be
 * attached to an element that exists in **both** transports — the stage — not to
 * a transport-specific one.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** The wheel effect, from its comment to the dependency list. */
function wheelEffect() {
  const start = client.indexOf('const onWheel = (event) =>')
  assert.ok(start > 0, 'the wheel listener must exist')
  return client.slice(Math.max(0, start - 1200), start + 700)
}

test('the wheel listener is attached to the stage, not the canvas', () => {
  const body = wheelEffect()
  assert.match(body, /const stage = stageRef\.current/, 'it must bind the stage')
  assert.match(body, /stage\.addEventListener\('wheel'/, 'and add the listener there')
  assert.doesNotMatch(body, /canvas\.addEventListener\('wheel'/, 'binding the canvas is what silently did nothing under mjpeg')
})

test('the stage exists in both transports and is never replaced', () => {
  // The guard is only sound while the stage is unconditional and outside the
  // transport ternary. If someone moves it inside, the wheel dies again.
  assert.match(client, /className: 'deb-stage', ref: stageRef/, 'the stage is a stable element')
  const stageAt = client.indexOf("className: 'deb-stage'")
  const imgAt = client.indexOf("h('img', {")
  assert.ok(stageAt > 0 && imgAt > stageAt, 'the stage wraps the transport-specific element')
})

test('wheel coordinates come from whatever is showing pixels', () => {
  // `toPageCoords` must use `surfaceRef`, which both branches assign, so a click
  // or a wheel lands where the viewer aimed it in either transport.
  const coords = client.slice(client.indexOf('const toPageCoords = (event) =>'))
  const head = coords.slice(0, 500)
  assert.match(head, /surfaceRef\.current/, 'coordinates come from the pixel surface')
  assert.doesNotMatch(head, /canvasRef\.current/, 'not from the canvas, which is absent under mjpeg')
})

test('the canvas branch is the only place canvasRef is assigned', () => {
  // This is the fact that made the bug: one ref, one branch. Keeping it explicit
  // makes the next reader see why a canvas-bound listener is unsafe.
  const assignments = [...client.matchAll(/canvasRef\.current = /g)]
  assert.equal(assignments.length, 1, 'canvasRef is assigned exactly once')
  const at = client.indexOf('canvasRef.current = ')
  const imgAt = client.indexOf("h('img', {")
  assert.ok(at > imgAt, 'and that assignment lives in the canvas branch, after the img branch')
})

test('the wheel is not passive, or preventDefault would be a no-op', () => {
  assert.match(wheelEffect(), /passive: false/, 'the listener must be able to cancel the GUI scroll')
})
