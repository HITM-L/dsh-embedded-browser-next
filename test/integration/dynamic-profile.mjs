/**
 * 动态档位可行性实验：流在跑的时候再调一次 `Page.startScreencast` 改
 * quality / maxWidth，会不会断流？改完帧是不是立刻变小？
 *
 * MJPEG 的 <img> 天然支持逐帧不同尺寸（每帧自己带宽高，浏览器逐帧重绘），
 * 所以「运动时降分辨率、静止时升清晰度」在传输层本来合法。唯一的未知是
 * CDP 那一端：重复 startScreencast 是替换参数（无缝），还是 stop + start（丢帧）。
 *
 * 这个脚本只回答这一件事，量三样东西：
 *   1. 每次改参数后，下一帧的间隔（有没有空档）
 *   2. 帧的字节数（参数生效了吗）
 *   3. 同一动作下 A/B 两档的「输入 → 帧」延迟差
 *
 *   node test/integration/dynamic-profile.mjs
 */

import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** 够长、够花，滚动必然重绘。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>dyn</title>
<style>body{margin:0;font:16px/1.6 sans-serif;background:#fff}
section{height:220px;padding:12px;border-bottom:1px solid #ddd;overflow:hidden}
.a{background:#eef}.b{background:#fee}.c{background:#efe}
img{width:180px;height:120px;object-fit:cover}</style></head><body>
${Array.from({ length: 60 }, (_, i) => `<section class="${['a', 'b', 'c'][i % 3]}"><h2>block ${i}</h2>
<img src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='180' height='120'><rect width='180' height='120' fill='hsl(${i * 37},70%,60%)'/><circle cx='90' cy='60' r='40' fill='hsl(${i * 61},60%,40%)'/></svg>">
<p>${'lorem ipsum dolor sit amet '.repeat(6)}</p></section>`).join('')}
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
    profileDir: join(tmpdir(), 'dsh-eb-dynprof'),
  },
  logger: silent,
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 两档：清晰档 = 面板实际需要的不缩放；快速档 = 0.55 倍边长 + 低质量。 */
const SHARP = { format: 'jpeg', quality: 88, maxWidth: 1151, maxHeight: 1726, everyNthFrame: 1 }
const FAST = { format: 'jpeg', quality: 55, maxWidth: 634, maxHeight: 950, everyNthFrame: 1 }

try {
  await manager.ensureBrowser()
  await manager.ensureSession('dyn', { url: base })
  await manager.activateSession('dyn')
  const record = manager.session('dyn')

  const arrivals = []
  record.page.on('Page.screencastFrame', (params) => {
    const bytes = Buffer.byteLength(params.data, 'base64')
    // 从 JPEG 的 SOF 段里读真实宽高，确认 CDP 是按 maxWidth 缩过的。
    const buf = Buffer.from(params.data, 'base64')
    let w = 0
    let h = 0
    for (let i = 2; i < buf.length - 8; ) {
      if (buf[i] !== 0xff) { i += 1; continue }
      const marker = buf[i + 1]
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        h = buf.readUInt16BE(i + 5)
        w = buf.readUInt16BE(i + 7)
        break
      }
      i += 2 + buf.readUInt16BE(i + 2)
    }
    arrivals.push({ at: Date.now(), bytes, w, h })
    void record.page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  })

  const wheel = (deltaY) =>
    record.page.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: 700, y: 450, deltaX: 0, deltaY, modifiers: 0,
    })

  /** 滚一轮，等帧稳定，返回这一轮的帧摘要 */
  const rollFor = async (ms) => {
    const from = arrivals.length
    const startedAt = Date.now()
    const timer = setInterval(() => void wheel(140).catch(() => {}), 16)
    await sleep(ms)
    clearInterval(timer)
    await sleep(120)
    const got = arrivals.slice(from)
    return { startedAt, got }
  }

  const summarize = (got) => {
    if (got.length === 0) return { frames: 0 }
    const sizes = got.map((f) => f.bytes).sort((a, b) => a - b)
    return {
      frames: got.length,
      medianKB: Math.round(sizes[Math.floor(sizes.length / 2)] / 1024),
      size: `${got.at(-1).w}x${got.at(-1).h}`,
      distinctSizes: [...new Set(got.map((f) => `${f.w}x${f.h}`))].length,
    }
  }

  // ── 第 1 步：清晰档启动，滚一轮 ────────────────────────────────
  await record.page.send('Page.startScreencast', SHARP)
  await sleep(300)
  const a = await rollFor(1500)

  // ── 第 2 步：CDP 拒绝重复 start，只能 stop+start。量这个空档 ────
  const beforeSwitch = arrivals.length
  const switchAt = Date.now()
  await record.page.send('Page.stopScreencast').catch(() => {})
  await record.page.send('Page.startScreencast', FAST)
  const stopStartMs = Date.now() - switchAt
  await sleep(60)
  const gapAfterSwitch = arrivals.length > beforeSwitch ? arrivals[beforeSwitch].at - switchAt : null
  const b = await rollFor(1500)

  // ── 第 3 步：再切回清晰档，确认能来回切 ────────────────────────
  const beforeBack = arrivals.length
  const backAt = Date.now()
  await record.page.send('Page.stopScreencast').catch(() => {})
  await record.page.send('Page.startScreencast', SHARP)
  const stopStartMsBack = Date.now() - backAt
  await sleep(60)
  const gapAfterBack = arrivals.length > beforeBack ? arrivals[beforeBack].at - backAt : null
  const c = await rollFor(1200)

  // ── 第 4 步：单次输入 → 首帧 的延迟，两档各测 20 次 ────────────
  const latencyUnder = async (profile, label) => {
    await record.page.send('Page.stopScreencast').catch(() => {})
    await record.page.send('Page.startScreencast', profile)
    await sleep(250)
    const samples = []
    for (let i = 0; i < 20; i += 1) {
      const before = arrivals.length
      const sentAt = Date.now()
      await wheel(120)
      const deadline = Date.now() + 1200
      while (arrivals.length === before && Date.now() < deadline) await sleep(2)
      if (arrivals.length > before) samples.push(arrivals[before].at - sentAt)
      await sleep(60)
    }
    samples.sort((x, y) => x - y)
    const at = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))]
    return {
      label,
      count: samples.length,
      p50: at(0.5) ?? null,
      p95: at(0.95) ?? null,
      max: samples.at(-1) ?? null,
    }
  }

  const sharpLatency = await latencyUnder(SHARP, 'sharp 88q 1151x1726')
  const fastLatency = await latencyUnder(FAST, 'fast 55q 634x950')

  await record.page.send('Page.stopScreencast').catch(() => {})

  console.log(JSON.stringify({
    rollSharp: summarize(a.got),
    rollFast: summarize(b.got),
    rollBackSharp: summarize(c.got),
    switchSeamless: {
      stopStartMs,
      stopStartMsBack,
      gapAfterSwitchMs: gapAfterSwitch,
      gapAfterBackMs: gapAfterBack,
    },
    latency: [sharpLatency, fastLatency],
  }, undefined, 2))

  const seamless = (gapAfterSwitch !== null && gapAfterSwitch < 120)
    && (gapAfterBack !== null && gapAfterBack < 120)
  console.log(seamless
    ? '\nOK    重复 startScreencast 是无缝改参（切档空档 < 120ms）'
    : '\nWARN  切档有空档，动态分辨率会可见地停一下')
} finally {
  await manager.stop({ keepProfile: false }).catch(() => {})
  await new Promise((resolve) => server.close(resolve))
}
