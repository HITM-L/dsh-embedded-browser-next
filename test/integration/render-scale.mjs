/**
 * Proves the render-multiplier plumbing end to end: the page rasterizes at
 * `viewport × renderScale` so the panel gets a sharp frame, while every
 * coordinate and the model-facing screenshot stay in CSS pixels.
 *
 * Requires the fixture page:
 *
 *   node test/fixtures/serve.mjs          # in another shell
 *   node test/integration/render-scale.mjs
 */

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const base = process.env.FIXTURE_BASE ?? 'http://127.0.0.1:8899/'
const VIEWPORT = { width: 1440, height: 900 }

const results = []
const step = async (name, fn) => {
  try {
    const value = await fn()
    results.push({ name, ok: true })
    console.log(`ok   ${name}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`)
    return value
  } catch (error) {
    results.push({ name, ok: false })
    console.log(`FAIL ${name}: ${error.message}`)
    throw error
  }
}

/** Read the pixel size out of a PNG IHDR chunk. */
function pngSize(buffer) {
  assert.equal(buffer.subarray(1, 4).toString('latin1'), 'PNG', 'expected PNG bytes')
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/**
 * Run one scenario under its own profile: Edge will not share a profile between
 * two processes, and the live DSH browser owns the default one.
 */
async function scenario(renderScale) {
  const manager = new BrowserManager({
    config: {
      mode: 'headless',
      idleShutdownMinutes: 0,
      viewport: '1440x900',
      renderScale,
      profileDir: join(tmpdir(), `dsh-eb-scale-${renderScale}-test`),
    },
    logger: silent,
  })
  const sid = `integration-scale-${renderScale}`
  try {
    await manager.navigate(sid, base)
    await step(`scale ${renderScale}: devicePixelRatio follows renderScale`, async () => {
      const ratio = await manager.evaluate(sid, 'window.devicePixelRatio')
      assert.equal(ratio, renderScale)
      return ratio
    })
    await step(`scale ${renderScale}: CSS viewport is unchanged`, async () => {
      const size = await manager.evaluate(sid, 'JSON.stringify({ w: window.innerWidth, h: window.innerHeight })')
      assert.deepEqual(JSON.parse(size), { w: VIEWPORT.width, h: VIEWPORT.height })
      return JSON.parse(size)
    })
    await step(`scale ${renderScale}: panel frame carries the multiplier`, async () => {
      const record = manager.session(sid)
      const raw = await record.page.send('Page.captureScreenshot', { format: 'png' })
      const size = pngSize(Buffer.from(raw.data, 'base64'))
      assert.deepEqual(size, {
        width: Math.round(VIEWPORT.width * renderScale),
        height: Math.round(VIEWPORT.height * renderScale),
      })
      return size
    })
    await step(`scale ${renderScale}: the model-facing screenshot stays 1x`, async () => {
      const shot = await manager.screenshot(sid, { format: 'png' })
      const size = pngSize(shot.data)
      assert.deepEqual(size, VIEWPORT)
      return size
    })
  } finally {
    await manager.stop().catch(() => {})
  }
}

/**
 * A tall panel reshapes the viewport by keeping the width and deriving the
 * height: the page keeps its desktop layout, the frame fills the Sidebar, and
 * the model-facing screenshot follows the new (taller) viewport rather than
 * silently cropping to the configured one.
 */
async function aspectScenario() {
  const manager = new BrowserManager({
    config: {
      mode: 'headless',
      idleShutdownMinutes: 0,
      viewport: '1440x900',
      renderScale: 1.5,
      profileDir: join(tmpdir(), 'dsh-eb-aspect-test'),
    },
    logger: silent,
  })
  const sid = 'integration-aspect'
  try {
    await manager.navigate(sid, base)
    const applied = await step('a 0.75 panel reshapes the viewport to 1440x1920', async () => {
      const size = await manager.fitViewport(sid, 0.75)
      assert.deepEqual({ width: size.width, height: size.height }, { width: 1440, height: 1920 })
      return size
    })
    await step('the CSS viewport really changed', async () => {
      const size = await manager.evaluate(sid, 'JSON.stringify({ w: innerWidth, h: innerHeight })')
      assert.deepEqual(JSON.parse(size), { w: 1440, h: 1920 })
      return JSON.parse(size)
    })
    await step('an unclipped model screenshot covers the whole tall viewport', async () => {
      const shot = await manager.screenshot(sid, { format: 'png' })
      const size = pngSize(shot.data)
      assert.deepEqual({ width: size.width, height: size.height }, { width: 1440, height: 1920 })
      return size
    })
    await step('a repeat request is a no-op, not another reshape', async () => {
      const size = await manager.fitViewport(sid, 0.75)
      assert.deepEqual({ width: size.width, height: size.height }, { width: 1440, height: 1920 })
      return size
    })
    await step('a navigation keeps the shaped viewport instead of resetting it', async () => {
      // `Emulation.setDeviceMetricsOverride` does not survive a cross-document
      // navigation; without the restore the panel would silently regain its
      // letterbox bands and the fill would look flaky.
      await manager.navigate(sid, `${base}?again=1`)
      const size = await manager.evaluate(sid, 'JSON.stringify({ w: innerWidth, h: innerHeight })')
      assert.deepEqual(JSON.parse(size), { w: applied.width, h: applied.height })
      return JSON.parse(size)
    })
    await step('an unusable aspect is refused', async () => {
      assert.equal(await manager.fitViewport(sid, 0), undefined)
      assert.equal(await manager.fitViewport(sid, Number.NaN), undefined)
      return 'refused'
    })
  } finally {
    await manager.stop().catch(() => {})
  }
}

try {
  await scenario(1)
  await scenario(1.5)
  await scenario(2)
  await aspectScenario()
} catch {
  /* the failing step already reported itself */
}

const failed = results.filter((entry) => entry.ok !== true)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
process.exitCode = failed.length === 0 ? 0 : 1
