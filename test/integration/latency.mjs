/**
 * 跟手程度的实测：输入 → 下一帧 的延迟，以及连续交互时的帧率。
 *
 * 这是主人最初不满的那件事（"有延迟、不跟手"），所以它必须有数字，不能只靠感觉。
 * 测的是 host 侧能负责的那一段：从 `Input.*` 发出，到 CDP 的 screencast 帧到达。
 * 浏览器把 MJPEG 画到屏幕的那一段属于渲染进程原生管线，Node 里测不到，不在这里假装。
 *
 *   node test/integration/latency.mjs
 */

import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** 一个够长、够花的页面，滚动时一定有东西要重绘。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>latency</title>
<style>body{margin:0;font:16px/1.6 sans-serif;background:#fff}
section{height:220px;padding:12px;border-bottom:1px solid #ddd}
.a{background:#eef}.b{background:#fee}.c{background:#efe}</style></head><body>
${Array.from({ length: 60 }, (_, i) => `<section class="${['a', 'b', 'c'][i % 3]}"><h2>block ${i}</h2><p>${'lorem ipsum dolor sit amet '.repeat(6)}</p></section>`).join('')}
</body></html>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

const manager = new BrowserManager({
  config: {
    mode: 'headless',
    idleShutdownMinutes: 0,
    viewport: '1440x900',
    renderScale: 1,
    fitPanelAspect: false,
    profileDir: join(tmpdir(), 'dsh-eb-latency-test'),
  },
  logger: silent,
})

const stats = (values) => {
  if (values.length === 0) return { count: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
  return {
    count: sorted.length,
    p50: Math.round(at(0.5)),
    p95: Math.round(at(0.95)),
    max: Math.round(sorted.at(-1)),
    avg: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
  }
}

try {
  await manager.ensureBrowser()
  await manager.ensureSession('lat', { url: base })
  await manager.activateSession('lat')
  const record = manager.session('lat')

  /** Everything the page sends, with arrival timestamps. */
  const arrivals = []
  record.page.on('Page.screencastFrame', (params) => {
    arrivals.push({ at: Date.now(), bytes: Buffer.byteLength(params.data, 'base64') })
    void record.page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  })
  await record.page.send('Page.startScreencast', { format: 'jpeg', quality: 85, maxWidth: 1151, maxHeight: 1380 })

  const waitForFrameAfter = async (since, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs
    let index = arrivals.filter((entry) => entry.at >= since).length
    const baseline = arrivals.length
    for (;;) {
      const fresh = arrivals.slice(baseline)
      if (fresh.length > index - (arrivals.length - baseline)) break
      if (Date.now() > deadline) return undefined
      await new Promise((resolve) => setTimeout(resolve, 4))
    }
    return arrivals.at(-1)
  }

  // ── 输入 → 帧 的延迟 ────────────────────────────────────────────
  const latencies = []
  for (let i = 0; i < 40; i += 1) {
    const before = arrivals.length
    const sentAt = Date.now()
    await record.page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: 700, y: 450, deltaX: 0, deltaY: 120, modifiers: 0,
    })
    // 等这一动作之后出现的第一帧
    const deadline = Date.now() + 1200
    while (arrivals.length === before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    if (arrivals.length > before) latencies.push(arrivals[before].at - sentAt)
    await new Promise((resolve) => setTimeout(resolve, 45))
  }

  // ── 连续交互下的帧率 ────────────────────────────────────────────
  const beforeFps = arrivals.length
  const fpsStart = Date.now()
  const scroller = setInterval(() => {
    void record.page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: 700, y: 450, deltaX: 0, deltaY: -140, modifiers: 0,
    }).catch(() => {})
  }, 16)
  await new Promise((resolve) => setTimeout(resolve, 3000))
  clearInterval(scroller)
  const elapsed = Date.now() - fpsStart
  const frames = arrivals.length - beforeFps
  const fps = (frames / elapsed) * 1000

  // ── 帧大小分布 ──────────────────────────────────────────────────
  const sizes = arrivals.map((entry) => entry.bytes).sort((a, b) => a - b)
  const medianBytes = sizes.length === 0 ? 0 : sizes[Math.floor(sizes.length / 2)]

  await record.page.send('Page.stopScreencast').catch(() => {})

  const result = {
    latencyMs: stats(latencies),
    fps: Number(fps.toFixed(1)),
    framesIn3s: frames,
    medianFrameKB: Math.round(medianBytes / 1024),
    throughputMBps: Number(((medianBytes * fps) / 1024 / 1024).toFixed(2)),
    rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
  }
  console.log(JSON.stringify(result, undefined, 2))

  // 判据：交互到出帧的 p95 落在"人眼觉得跟手"的范围里
  if (result.latencyMs.count > 5) {
    if (result.latencyMs.p95 > 150) {
      console.log(`\nWARN  输入→帧 p95 = ${result.latencyMs.p95}ms，超过 150ms 会明显不跟手`)
      process.exitCode = 1
    } else {
      console.log(`\nOK    输入→帧 p95 = ${result.latencyMs.p95}ms`)
    }
  } else {
    console.log('\nWARN  可用延迟样本太少，浏览器可能没有真的滚动')
    process.exitCode = 1
  }
} finally {
  await manager.stop({ keepProfile: false }).catch(() => {})
  await new Promise((resolve) => server.close(resolve))
}
