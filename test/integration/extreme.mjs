/**
 * 真 Edge 极限场景：视口、输入坐标、MJPEG 真帧、CDP 断线自愈。
 *
 * 自己起 fixture 页面（不依赖 test/fixtures/serve.mjs），这样一条命令就能跑：
 *
 *   node test/integration/extreme.mjs
 *
 * 每个场景用独立的临时 profile —— Edge 不会在两个进程间共享 profile，
 * 而活的 DSH 浏览器占着默认那个。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'
import { MjpegSink } from '../../lib/mjpeg.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** 一个全屏可点击页面：点哪儿就把坐标写进 title。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>none</title>
<style>html,body{margin:0;height:100%;background:#123} #hit{position:fixed;inset:0}</style></head>
<body><div id="hit"></div>
<script>
addEventListener('click', (e) => { document.title = e.clientX + ',' + e.clientY })
</script></body></html>`

const results = []
async function step(name, fn) {
  const started = Date.now()
  try {
    const value = await fn()
    results.push({ name, ok: true, ms: Date.now() - started })
    console.log(`ok   ${name}${value === undefined ? '' : ` → ${JSON.stringify(value)}`}`)
    return value
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, error: error.message })
    console.log(`FAIL ${name}: ${error.message}`)
    return undefined
  }
}

/** Carry the fixture page on a local server. */
async function startFixture() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(PAGE)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, base: `http://127.0.0.1:${server.address().port}/` }
}

/** Read the page title (the click coordinates land there). */
async function title(page) {
  const result = await page.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true })
  return result.result?.value
}

/** A tiny collector that stands in for the HTTP response an <img> would own. */
function fakeResponse() {
  return {
    chunks: [],
    writableLength: 0,
    writeHead() {},
    flushHeaders() {},
    write(chunk) { this.chunks.push(Buffer.from(chunk)); return true },
    end() {},
    on() {},
    off() {},
  }
}

/** The four numbers that make a JPEG a JPEG. */
function looksLikeJpeg(buffer) {
  return buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer.at(-2) === 0xff && buffer.at(-1) === 0xd9
}

/** SOF0/SOF2 carries the real frame size. */
function jpegSize(buffer) {
  let i = 2
  while (i < buffer.length - 1) {
    if (buffer[i] !== 0xff) { i += 1; continue }
    const marker = buffer[i + 1]
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
    const length = buffer.readUInt16BE(i + 2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) }
    }
    i += 2 + length
  }
  return undefined
}

const fixture = await startFixture()
const scenarios = []

try {
  // ── 1. 视口极端比例 ──────────────────────────────────────────────
  const extreme = new BrowserManager({
    config: {
      mode: 'headless',
      idleShutdownMinutes: 0,
      viewport: '1440x900',
      renderScale: 1,
      fitPanelAspect: true,
      profileDir: join(tmpdir(), 'dsh-eb-extreme-viewport-test'),
    },
    logger: silent,
  })

  await step('browser starts headless', async () => {
    await extreme.ensureBrowser()
    assert.equal(extreme.mode, 'headless')
    return { port: extreme.port }
  })

  await step('session opens and fits a very wide panel', async () => {
    await extreme.ensureSession('wide', { url: fixture.base })
    const applied = await extreme.fitViewport('wide', 4) // 4:1
    const record = extreme.session('wide')
    assert.equal(applied.width, 1440)
    assert.ok(applied.height >= 400 && applied.height <= 4000, `height out of range: ${applied.height}`)
    assert.deepEqual({ width: record.viewport.width, height: record.viewport.height }, { width: applied.width, height: applied.height })
    return applied
  })

  await step('session fits a very tall panel', async () => {
    await extreme.ensureSession('tall', { url: fixture.base })
    const applied = await extreme.fitViewport('tall', 0.25) // 1:4
    assert.equal(applied.width, 1440)
    assert.ok(applied.height <= 4000, `height must stay clamped, got ${applied.height}`)
    return applied
  })

  await step('an absurd aspect is refused instead of producing a 0-height viewport', async () => {
    const refused = []
    for (const aspect of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1e9]) {
      // Documented contract: an unusable aspect returns undefined, it never
      // produces a degenerate viewport.
      const applied = await extreme.fitViewport('wide', aspect)
      assert.equal(applied, undefined, `aspect ${aspect} must be refused`)
      refused.push(String(aspect))
    }
    // And the previous shape must be untouched by the refusals.
    const record = extreme.session('wide')
    assert.deepEqual({ width: record.viewport.width, height: record.viewport.height }, { width: 1440, height: 400 })
    return refused
  })

  await step('navigation keeps the shaped viewport', async () => {
    const before = extreme.session('wide').viewport
    await extreme.navigate('wide', `${fixture.base}?second`)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const after = extreme.session('wide').viewport
    assert.deepEqual({ width: after.width, height: after.height }, { width: before.width, height: before.height })
    const measured = await extreme.session('wide').page.send('Runtime.evaluate', {
      expression: 'innerWidth + "x" + innerHeight',
      returnByValue: true,
    })
    return { recorded: `${after.width}x${after.height}`, actual: measured.result?.value }
  })

  await step('the CSS viewport Edge really uses matches what we recorded', async () => {
    const record = extreme.session('wide')
    const measured = await record.page.send('Runtime.evaluate', {
      expression: 'JSON.stringify([innerWidth, innerHeight])',
      returnByValue: true,
    })
    const [width, height] = JSON.parse(measured.result.value)
    assert.equal(width, record.viewport.width, 'innerWidth drifted from the recorded viewport')
    assert.equal(height, record.viewport.height, 'innerHeight drifted from the recorded viewport')
    return { width, height }
  })

  // ── 2. 输入坐标端到端 ────────────────────────────────────────────
  await step('a click at each corner lands at that corner of the page', async () => {
    const record = extreme.session('wide')
    const { width, height } = record.viewport
    const points = [
      { x: 5, y: 5 },
      { x: width - 5, y: 5 },
      { x: 5, y: height - 5 },
      { x: width - 5, y: height - 5 },
      { x: Math.floor(width / 2), y: Math.floor(height / 2) },
    ]
    const landed = []
    for (const point of points) {
      await record.page.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1,
      })
      await record.page.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1,
      })
      await new Promise((resolve) => setTimeout(resolve, 80))
      const raw = await title(record.page)
      const [x, y] = raw.split(',').map(Number)
      landed.push({ sent: point, got: { x, y } })
      // 一个像素的舍入是允许的，几十个像素就是映射错了
      assert.ok(Math.abs(x - point.x) <= 2, `x ${point.x} landed at ${x}`)
      assert.ok(Math.abs(y - point.y) <= 2, `y ${point.y} landed at ${y}`)
    }
    return landed.length
  })

  // ── 3. MJPEG 真帧 ───────────────────────────────────────────────
  await step('screencast frames arrive as real JPEGs at the shaped size', async () => {
    const record = extreme.session('wide')
    // Chrome only emits screencast frames for the **active** tab, so the session
    // under test has to be brought to the front first.
    await extreme.activateSession('wide')
    const sink = new MjpegSink({ response: fakeResponse(), logger: silent })
    sink.sessionId = 'wide'
    const frames = []
    record.page.on('Page.screencastFrame', (params) => {
      frames.push(Buffer.from(params.data, 'base64'))
      void record.page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
    })
    await record.page.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: 1151, maxHeight: 1380 })
    // 动一下页面，保证 change-driven 的 screencast 有东西可发
    await record.page.send('Runtime.evaluate', { expression: 'document.body.style.background = "#4a1"' })
    await new Promise((resolve) => setTimeout(resolve, 700))
    await record.page.send('Page.stopScreencast').catch(() => {})
    assert.ok(frames.length > 0, 'no frames arrived at all')
    const first = frames[0]
    assert.ok(looksLikeJpeg(first), 'frame is not a complete JPEG')
    const size = jpegSize(first)
    assert.ok(size !== undefined, 'frame has no SOF marker')
    // 帧被 maxWidth/maxHeight 缩放过，但不应是把视口压成 1 像素
    assert.ok(size.width > 100 && size.height > 100, `implausible frame size ${size.width}x${size.height}`)
    return { frames: frames.length, size: `${size.width}x${size.height}`, bytes: first.length }
  })

  // ── 4. CDP 断线自愈 ─────────────────────────────────────────────
  await step('a closed CDP wire is detected and the browser is recycled', async () => {
    const before = extreme.port
    extreme.cdp.close() // 模拟 Edge 单方面掐断 DevTools socket
    assert.equal(extreme.cdp.closed, true, 'the wire must report itself closed')
    await extreme.ensureBrowser()
    assert.notEqual(extreme.port, before, 'a clean restart must produce a new DevTools port')
    assert.equal(extreme.cdp.closed, false)
    // 真的能用
    await extreme.ensureSession('after-recycle', { url: fixture.base })
    const record = extreme.session('after-recycle')
    const measured = await record.page.send('Runtime.evaluate', { expression: '1+1', returnByValue: true })
    assert.equal(measured.result.value, 2)
    return { oldPort: before, newPort: extreme.port }
  })

  await extreme.stop({ keepProfile: false }).catch(() => {})
} finally {
  await new Promise((resolve) => fixture.server.close(resolve))
}

// ── 汇总 ─────────────────────────────────────────────────────────
const failed = results.filter((row) => row.ok !== true)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  for (const row of failed) console.log(`  ✖ ${row.name}: ${row.error}`)
  process.exitCode = 1
}
