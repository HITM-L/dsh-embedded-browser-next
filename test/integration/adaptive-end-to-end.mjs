/**
 * 动态档位的端到端验证：真 Edge → 真 ScreencastHub → 真 MJPEG HTTP 流。
 *
 * `dynamic-profile.mjs` 只证明了「CDP 那边换参数要 stop+start、换完帧确实变小」。
 * 这里证明的是**整条链路接上之后真的会换**：滚动时面板收到的是小帧，手一停
 * 收到的又是清晰帧，中间不会因为切档掉链子。
 *
 * 量四件事：
 *   1. 滚动窗口内面板收到的帧是不是明显变小了
 *   2. 滚动窗口内的帧率（跟手靠它）
 *   3. 停手之后 hub 有没有回到 sharp，帧是不是变大回来
 *   4. 整段里流有没有断（帧号连续、没有长空档）
 *
 *   node test/integration/adaptive-end-to-end.mjs
 */

import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// **Must run before the modules load.** `logFile()` resolves its path once, at
// module evaluation time, and ESM imports are hoisted above every statement in
// this file — so a plain assignment next to the imports ran *after* the log was
// already pointed at the real `browser-stream.log`, and this test wrote its
// `profile sid=e2e` lines into the host's diagnostics. Dynamic imports are the
// only way to order the two.
process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { BrowserManager } = await import('../../lib/browser.js')
const { ScreencastHub } = await import('../../lib/screencast.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 长、花、有图，滚动必然重绘；带视频式的大色块，模拟"重内容页"。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>e2e</title>
<style>body{margin:0;font:16px/1.6 sans-serif}
section{height:240px;padding:14px;border-bottom:1px solid #ccc;overflow:hidden}
section:nth-child(3n){background:#eef}section:nth-child(3n+1){background:#fee}section:nth-child(3n+2){background:#efe}
.grad{float:right;width:220px;height:160px;border-radius:10px;margin-left:12px}
</style></head><body>
${Array.from({ length: 80 }, (_, i) => `<section><div class="grad" style="background:linear-gradient(${i * 23}deg,hsl(${i * 31},75%,55%),hsl(${i * 47 + 90},70%,45%))"></div><h2>block ${i}</h2><p>${'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(5)}</p></section>`).join('')}
</body></html>`

const pageServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
await new Promise((resolve) => pageServer.listen(0, '127.0.0.1', resolve))
const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`

const manager = new BrowserManager({
  config: {
    mode: 'headless',
    idleShutdownMinutes: 0,
    viewport: '1440x900',
    renderScale: 1,
    fitPanelAspect: false,
    profileDir: join(tmpdir(), 'dsh-eb-adaptive-e2e'),
  },
  logger: silent,
})

const hub = new ScreencastHub({
  manager,
  logger: silent,
  viewport: { width: 1440, height: 900 },
  renderScale: 1,
  fitPanelAspect: false,
  quality: 85,
  maxWidth: 1151,
  maxHeight: 719,
  human: { snapshot: () => ({}), snapshotAll: () => [], done() {}, cancel() {}, request: async () => undefined },
  adaptive: true,
  fastScale: 0.55,
  fastQuality: 50,
})

/** 面板收到的帧：{ at, bytes }。 */
const frames = []

/** 从 multipart 流里切出每一帧，记下到达时刻和字节数。 */
function followMultipart(response) {
  const header = String(response.headers['content-type'] ?? '')
  const boundary = /boundary=(.+)$/.exec(header)?.[1]
  if (boundary === undefined) throw new Error(`no multipart boundary in ${header}`)
  const delimiter = Buffer.from(`--${boundary}`)
  let pending = Buffer.alloc(0)
  response.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk])
    for (;;) {
      const at = pending.indexOf(delimiter)
      if (at < 0) return
      const rest = pending.subarray(at + delimiter.length)
      const headEnd = rest.indexOf('\r\n\r\n')
      if (headEnd < 0) return
      const lengthText = /Content-Length: (\d+)/i.exec(rest.subarray(0, headEnd).toString())
      if (lengthText === null) return
      const length = Number(lengthText[1])
      const bodyStart = headEnd + 4
      if (rest.length < bodyStart + length) return
      frames.push({ at: Date.now(), bytes: length })
      pending = rest.subarray(bodyStart + length)
    }
  })
}

const sinkServer = http.createServer((req, res) => {
  if (req.url !== '/stream') {
    res.writeHead(404).end()
    return
  }
  void hub.attachMjpeg('e2e', res)
})
await new Promise((resolve) => sinkServer.listen(0, '127.0.0.1', resolve))
const sinkPort = sinkServer.address().port

/** 贴时间点走 stderr，管道只看最后几十行时也能定位卡在哪一步。 */
const step = (label) => console.error(`[step] ${new Date().toISOString().slice(11, 23)} ${label}`)

/** 收尾不许把脚本挂死：任何一步超时就记一笔然后继续。 */
const withTimeout = (promise, ms, label) => {
  let timer
  return Promise.race([
    Promise.resolve(promise)
      .catch(() => {})
      // The loser of the race must be disarmed, or a step that finished in 3 ms
      // still logs "did not settle" eight seconds later and reads like a hang.
      .finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        console.error(`[teardown] ${label} did not settle in ${ms}ms`)
        resolve()
      }, ms)
    }),
  ])
}

const median = (values) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

/** 帧间隔的 p95：这是「卡一下」的量化，比平均帧率更能说明手感。 */
const gapP95 = (list) => {
  const gaps = []
  for (let i = 1; i < list.length; i += 1) gaps.push(list[i].at - list[i - 1].at)
  if (gaps.length === 0) return 0
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length * 0.95)]
}

/** 面板那一端的 HTTP 请求，收尾时要主动断开。 */
let clientRequest

try {
  step('ensureBrowser')
  await manager.ensureBrowser()
  step('ensureSession')
  await manager.ensureSession('e2e', { url: pageUrl })
  await manager.activateSession('e2e')
  const record = manager.session('e2e')

  // 面板连上来（一个真的 <img> 就是这样拿帧的）。
  step('attach panel')
  await new Promise((resolve, reject) => {
    clientRequest = http.get({ host: '127.0.0.1', port: sinkPort, path: '/stream' }, (response) => {
      followMultipart(response)
      response.on('error', () => {})
      resolve()
    })
    clientRequest.on('error', reject)
  })
  // 等 welcome + seedFrame + 第一个 screencast
  await sleep(1200)
  step(`attached, frames so far=${frames.length}`)

  const wheel = (dy) => record.page.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: 700, y: 430, deltaX: 0, deltaY: dy, modifiers: 0,
  })

  const windowOf = (from, to) => frames.filter((f) => f.at >= from && f.at < to)

  /** 滚一段，返回那段窗口里的帧。`adaptive` 决定这轮跑不跑动态档位。 */
  const rollFor = async (ms) => {
    const from = Date.now()
    const scroller = setInterval(() => {
      hub.noteActivity()
      void wheel(150).catch(() => {})
    }, 16)
    await sleep(ms)
    clearInterval(scroller)
    const to = Date.now()
    return { from, to, frames: windowOf(from, to) }
  }

  // ── 基准轮：钉死在 sharp，用来量「不做动态档位时滚动有多重」 ─────
  step('baseline: pin sharp')
  hub.adaptive = false
  hub.profile = 'sharp'
  await withTimeout(hub.restartStream(), 8000, 'restartStream(sharp)')
  await sleep(500)
  step('baseline: roll')
  const baseline = await rollFor(2000)
  const baselineMedian = median(baseline.frames.map((f) => f.bytes))
  const baselineFps = baseline.frames.length / ((baseline.to - baseline.from) / 1000)
  step(`baseline done frames=${baseline.frames.length} medianKB=${Math.round(baselineMedian / 1024)}`)

  // ── 实验轮：打开动态档位，同一动作同一页面 ──────────────────────
  await sleep(600)
  step('adaptive: enable')
  hub.adaptive = true
  await withTimeout(hub.restartStream(), 8000, 'restartStream(adaptive)')
  await sleep(400)
  step('adaptive: roll')
  const adaptiveRoll = await rollFor(2000)
  const adaptiveMedian = median(adaptiveRoll.frames.map((f) => f.bytes))
  const adaptiveFps = adaptiveRoll.frames.length / ((adaptiveRoll.to - adaptiveRoll.from) / 1000)
  const profileWhileRolling = hub.profile
  step(`adaptive done frames=${adaptiveRoll.frames.length} medianKB=${Math.round(adaptiveMedian / 1024)} profile=${profileWhileRolling}`)

  // ── 停手：等它自己回 sharp ─────────────────────────────────────
  // 静止页面不出帧是 screencast 的本性（change-driven），所以这里只看档位。
  await sleep(900)
  const profileAfterRest = hub.profile

  // ── 端到端延迟：一次孤立输入 → 面板收到完整帧 ──────────────────
  // 孤立点击**不该**换档（换档 3~61ms，省下的传输是同一量级），所以两轮应当
  // 跑出同一个数。这条断言守的是"没有为了动态档位给单击加代价"。
  const isolatedLatency = async () => {
    const samples = []
    for (let i = 0; i < 12; i += 1) {
      const before = frames.length
      const sentAt = Date.now()
      hub.noteActivity()
      await wheel(120).catch(() => {})
      const deadline = Date.now() + 1500
      while (frames.length === before && Date.now() < deadline) await sleep(2)
      if (frames.length > before) samples.push(frames[before].at - sentAt)
      await sleep(420) // 足够长，确保下一次仍是一次孤立的起手
    }
    samples.sort((a, b) => a - b)
    const at = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))]
    return { count: samples.length, p50: at(0.5) ?? null, p95: at(0.95) ?? null }
  }

  hub.adaptive = false
  hub.profile = 'sharp'
  step('latency: sharp')
  await withTimeout(hub.restartStream(), 8000, 'restartStream(latency sharp)')
  await sleep(400)
  const sharpLatency = await isolatedLatency()
  step(`latency sharp done ${JSON.stringify(sharpLatency)}`)

  hub.adaptive = true
  step('latency: adaptive')
  await withTimeout(hub.restartStream(), 8000, 'restartStream(latency adaptive)')
  await sleep(400)
  const adaptiveLatency = await isolatedLatency()
  step(`latency adaptive done ${JSON.stringify(adaptiveLatency)}`)

  // ── 空档检查：滚动窗口里有没有超过 250ms 的断流 ─────────────────
  let biggestGap = 0
  for (let i = 1; i < adaptiveRoll.frames.length; i += 1) {
    biggestGap = Math.max(biggestGap, adaptiveRoll.frames[i].at - adaptiveRoll.frames[i - 1].at)
  }
  const baselineGapP95 = gapP95(baseline.frames)
  const adaptiveGapP95 = gapP95(adaptiveRoll.frames)

  const round = (value) => Math.round(value * 10) / 10
  console.log(JSON.stringify({
    sharpRoll: {
      frames: baseline.frames.length,
      fps: round(baselineFps),
      medianKB: Math.round(baselineMedian / 1024),
      gapP95Ms: baselineGapP95,
    },
    adaptiveRoll: {
      frames: adaptiveRoll.frames.length,
      fps: round(adaptiveFps),
      medianKB: Math.round(adaptiveMedian / 1024),
      gapP95Ms: adaptiveGapP95,
    },
    shrinkTo: baselineMedian === 0 ? null : Math.round((adaptiveMedian / baselineMedian) * 100) / 100,
    afterRestProfile: profileAfterRest,
    isolatedClickLatency: { sharp: sharpLatency, adaptive: adaptiveLatency },
    biggestGapMs: biggestGap,
  }, undefined, 2))

  const frameDrop = baselineMedian === 0 ? 1 : adaptiveMedian / baselineMedian
  const clickCost = (adaptiveLatency.p50 ?? 0) - (sharpLatency.p50 ?? 0)
  const checks = [
    [profileWhileRolling === 'fast', `滚动时应当切到 fast（实际 ${profileWhileRolling}）`],
    [profileAfterRest === 'sharp', `停手后应当回到 sharp（实际 ${profileAfterRest}）`],
    [baselineMedian > 0, '基准轮必须收到帧（页面真的在滚动）'],
    [frameDrop < 0.6, `滚动帧应当明显变小（${Math.round(adaptiveMedian / 1024)}KB vs 基准 ${Math.round(baselineMedian / 1024)}KB，缩到 ${Math.round(frameDrop * 100)}%）`],
    [adaptiveFps >= 8, `滚动帧率不能塌（实际 ${round(adaptiveFps)} fps）`],
    [adaptiveFps >= baselineFps * 0.9, `动态档位不能把帧率拖下去（${round(adaptiveFps)} vs ${round(baselineFps)} fps）`],
    [adaptiveGapP95 <= Math.max(baselineGapP95 * 1.15, baselineGapP95 + 6), `滚动帧间隔 p95 不能变差（${adaptiveGapP95}ms vs 基准 ${baselineGapP95}ms）`],
    [biggestGap < 260, `滚动里不能有长空档（最长 ${biggestGap}ms）`],
    [clickCost <= 15, `孤立单击不该为动态档位付代价（p50 差 ${clickCost}ms）`],
  ]
  let bad = 0
  for (const [ok, label] of checks) {
    console.log(`${ok ? 'OK   ' : 'FAIL '} ${label}`)
    if (!ok) bad += 1
  }
  console.log(bad === 0 ? '\nPASS 动态档位端到端成立' : `\nFAIL ${bad} 项不成立`)
  if (bad > 0) process.exitCode = 1
} finally {
  step('teardown')
  clientRequest?.destroy()
  await withTimeout(hub.close(), 6000, 'hub.close')
  await withTimeout(manager.stop({ keepProfile: false }), 10000, 'manager.stop')
  sinkServer.closeAllConnections?.()
  pageServer.closeAllConnections?.()
  await withTimeout(new Promise((resolve) => sinkServer.close(resolve)), 4000, 'sinkServer.close')
  await withTimeout(new Promise((resolve) => pageServer.close(resolve)), 4000, 'pageServer.close')
  step('teardown complete')
}
