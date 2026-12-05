/**
 * 完整生命周期：真 BrowserManager + 真 ScreencastHub + 真 MjpegSink，**真实时钟**。
 *
 * 前面几层都是在假件上验的逻辑（假 manager、假时钟）。这一层回答的是另一个问题：
 * 把整套东西按真实节奏跑几分钟，看门狗会不会乱动、流会不会自己停、状态会不会泄漏。
 *
 *   node test/integration/lifecycle.mjs          # 约 90 秒
 *
 * 用的是独立临时 profile，不会碰到活的 DSH 浏览器。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'
import { ScreencastHub } from '../../lib/screencast.js'
import { MjpegSink } from '../../lib/mjpeg.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** 一页长文，静止时不该有任何重绘。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>lifecycle</title>
<style>body{margin:0;font:16px/1.6 sans-serif}section{height:200px;border-bottom:1px solid #ddd}</style>
</head><body>${Array.from({ length: 40 }, (_, i) => `<section>block ${i} ${'text '.repeat(20)}</section>`).join('')}</body></html>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

const results = []
async function step(name, fn) {
  const started = Date.now()
  try {
    const value = await fn()
    results.push({ name, ok: true })
    console.log(`ok   ${name}${value === undefined ? '' : ` → ${JSON.stringify(value)}`} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
    return value
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
    console.log(`FAIL ${name}: ${error.message}`)
    return undefined
  }
}

/** 一个只记录写入的 response，够 MjpegSink 用。 */
function fakeResponse() {
  return {
    writableLength: 0,
    writeHead() {},
    flushHeaders() {},
    write() { return true },
    end() {},
    on() {},
    off() {},
  }
}

const human = {
  snapshot: () => undefined,
  snapshotAll: () => [],
  cancel: () => {},
  cancelAll: () => {},
}

const manager = new BrowserManager({
  config: {
    mode: 'headless',
    idleShutdownMinutes: 0,
    viewport: '1440x900',
    renderScale: 1,
    fitPanelAspect: false,
    profileDir: join(tmpdir(), 'dsh-eb-lifecycle-test'),
  },
  logger: silent,
})

let hub
let restarts = 0
let stops = 0

try {
  await manager.ensureBrowser()
  await manager.ensureSession('live', { url: base })
  await manager.activateSession('live')

  hub = new ScreencastHub({
    manager,
    logger: silent,
    human,
    viewport: { width: 1440, height: 900 },
    renderScale: 1,
    fitPanelAspect: false,
    transport: 'mjpeg',
    quality: 85,
    maxWidth: 1151,
    maxHeight: 1380,
    pollMs: 140,
  })

  // 计一次真实的重启：包装 hub 自己的两个内部步骤，而不是替换它们。
  // 同时记下来源，否则"多了一次重启"只能靠猜。
  const restartLog = []
  const startedAt = Date.now()
  const realStop = hub.stopStream.bind(hub)
  const realStart = hub.startStream.bind(hub)
  hub.stopStream = async () => { stops += 1; return realStop() }
  hub.startStream = async (id) => {
    restarts += 1
    const stack = String(new Error().stack ?? '').split('\n').slice(2, 5).map((line) => line.trim())
    restartLog.push({ at: Date.now() - startedAt, stack })
    return realStart(id)
  }

  // 挂一个真的 MJPEG 观察者，并接上 hub 的生命周期（生产里由 attachMjpeg 负责）。
  const sink = new MjpegSink({ response: fakeResponse(), logger: silent })
  sink.sessionId = 'live'
  sink.watching = true
  sink.focusedAt = Date.now()
  /** Input arrives over the socket in production; only its sessionId matters here. */
  const viewerConn = {
    sessionId: 'live',
    sendJson: () => {},
    sendBinary: () => {},
    bufferedAmount: 0,
    focusedAt: Date.now(),
  }
  hub.connections.add(sink)
  sink.on('close', () => {
    hub.connections.delete(sink)
    void hub.sync()
  })

  await step('流启动：screencast 真的在跑', async () => {
    await hub.sync()
    assert.equal(hub.watched, 'live', 'the hub must hold this session in front')
    assert.ok(hub.stream !== undefined, 'a screencast must be running')
    return { watched: hub.watched }
  })

  await step('静止 30 秒：看门狗一次都不该重启', async () => {
    const before = restarts
    await new Promise((resolve) => setTimeout(resolve, 30_000))
    assert.equal(restarts - before, 0, `the watchdog restarted an idle page ${restarts - before} times`)
    const health = hub.healthOf('live')
    return { gate: health.gate, idleFor: Math.round((Date.now() - health.lastFrameAt) / 1000) }
  })

  await step('持续移动鼠标 10 秒：mousemove 不算“该重绘”，仍不重启', async () => {
    const before = restarts
    for (let i = 0; i < 10; i += 1) {
      await hub.handleMessage(viewerConn, { type: 'input', kind: 'mouse', event: 'move', x: 100 + i * 5, y: 200 })
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.equal(restarts - before, 0, 'a bare mousemove must not arm the watchdog')
    return { restarts: restarts - before }
  })

  await step('真卡死（人为停掉 screencast）+ 一次滚动：看门狗在数秒内把它救回来', async () => {
    const before = restarts
    // 制造“有输入、却没帧”的管道故障
    await hub.stream.page.send('Page.stopScreencast').catch(() => {})
    await hub.handleMessage(viewerConn, { type: 'input', kind: 'wheel', x: 700, y: 400, deltaX: 0, deltaY: 200 })
    const deadline = Date.now() + 25_000
    while (restarts === before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    assert.ok(restarts > before, 'a genuinely dead screencast must be restarted')
    // 并且恢复后真的能出帧
    await new Promise((resolve) => setTimeout(resolve, 1500))
    return { restarts: restarts - before, framesWritten: sink.frames }
  })

  await step('恢复之后再静止 15 秒：不该因为刚才的重启而继续抖', async () => {
    const before = restarts
    await new Promise((resolve) => setTimeout(resolve, 15_000))
    if (restarts !== before) {
      const extra = restartLog.slice(-(restarts - before))
      console.log('     extra restarts:', JSON.stringify(extra, undefined, 1))
    }
    assert.equal(restarts - before, 0, `after healing it must settle down again (see log above)`)
    return { restarts: restarts - before }
  })

  await step('观察者离开：流停止，不被继续编码', async () => {
    const beforeStop = stops
    sink.close()
    await new Promise((resolve) => setTimeout(resolve, 1200))
    assert.ok(stops > beforeStop || hub.stream === undefined, 'closing the viewer must stop the screencast')
    return { stops: stops - beforeStop, stream: hub.stream === undefined ? 'stopped' : 'running' }
  })

  await step('同一会话重开观察者：能重新起流', async () => {
    const next = new MjpegSink({ response: fakeResponse(), logger: silent })
    next.sessionId = 'live'
    next.watching = true
    next.focusedAt = Date.now()
    hub.connections.add(next)
    next.on('close', () => { hub.connections.delete(next) })
    await hub.sync()
    assert.equal(hub.watched, 'live')
    assert.ok(hub.stream !== undefined, 'the stream must come back for a new viewer')
    next.close()
    return 'restarted'
  })
} finally {
  hub?.stateTimer && clearInterval(hub.stateTimer)
  await manager.stop({ keepProfile: false }).catch(() => {})
  await new Promise((resolve) => server.close(resolve))
}

const failed = results.filter((row) => row.ok !== true)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
  for (const row of failed) console.log(`  ✖ ${row.name}: ${row.error}`)
  process.exitCode = 1
}
