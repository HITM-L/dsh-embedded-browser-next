/**
 * 双会话同时看两个页面时，前台的帧率会不会被后台拖垮？
 *
 * 主人 2026-11-23 的抱怨："两个会话同时用内置浏览器，就卡住了。"
 * 现场日志：交互窗口 fps p50=3，而单会话压测是 57.7。
 *
 * 这个脚本把两件事分开测，避免"感觉"：
 *   A. 只有前台 session 出帧（screencast）
 *   B. 后台 session 也在出帧（每 140ms 全尺寸截图，就是插件里的 poller 规格）
 * 其余条件完全相同：同一 Edge、同一页面、同一视口。
 *
 *   node test/integration/dual-session.mjs
 */
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 持续重绘的页面：screencast 只对"真的在变"的画面出帧，静止页会测出 0。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>dual</title>
<style>body{margin:0;background:#111;overflow:hidden}
@keyframes spin{to{transform:rotate(360deg)}}
.box{width:70vmin;height:70vmin;margin:8vh auto;border-radius:24px;
 background:conic-gradient(#f43,#f90,#fd0,#0f8,#08f,#80f,#f43);animation:spin 1.6s linear infinite}
.row{display:flex;gap:8px;justify-content:center}
.row div{width:8vmin;height:8vmin;background:#fff2;animation:spin 3s linear infinite reverse}
</style></head><body>
<div class="box"></div><div class="row"><div></div><div></div><div></div><div></div></div>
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
    profileDir: join(tmpdir(), 'dsh-eb-dual-test'),
  },
  logger: silent,
})

/** A 的帧到达时刻。 */
const frames = []
/** B 每 140ms 截一次全尺寸图（= 插件 poller 的规格），跑到 stop 为止。 */
let pollStop = false

try {
  await manager.ensureBrowser()
  await manager.ensureSession('a', { url: base })
  await manager.ensureSession('b', { url: base })
  const a = manager.session('a')
  const b = manager.session('b')

  a.page.on('Page.screencastFrame', (params) => {
    frames.push(Date.now())
    void a.page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  })

  await manager.activateSession('a')
  await a.page.send('Page.startScreencast', {
    format: 'jpeg', quality: 85, maxWidth: 1151, maxHeight: 1380, everyNthFrame: 1,
  })
  await sleep(600) // 让第一帧起来

  const measure = async (ms) => {
    const started = Date.now()
    const before = frames.length
    await sleep(ms)
    const elapsed = (Date.now() - started) / 1000
    return Math.round(((frames.length - before) / elapsed) * 10) / 10
  }

  const runPoll = (label) => {
    void (async () => {
      let count = 0
      while (!pollStop) {
        const t0 = Date.now()
        try {
          await b.page.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, optimizeForSpeed: true })
          count += 1
          b.__pollCount = count
        } catch { /* 忽略：抢占效果才是被测对象 */ }
        await sleep(Math.max(0, 140 - (Date.now() - t0)))
      }
    })()
    return label
  }

  // A. 只有前台出帧
  const solo1 = await measure(3000)
  console.log(`A 只有前台 screencast            : ${solo1} fps`)

  // B. 后台也每 140ms 截全尺寸图
  pollStop = false
  runPoll('poll')
  const withPoll = await measure(3000)
  const pollCount = b.__pollCount ?? 0
  console.log(`B 后台每 140ms 截全尺寸（${pollCount} 次）: ${withPoll} fps`)

  // C. 停掉后台，确认能恢复（证明是可逆的抢占，不是永久劣化）
  pollStop = true
  await sleep(400)
  const solo2 = await measure(3000)
  console.log(`C 停掉后台之后                     : ${solo2} fps`)

  const drop = solo1 > 0 ? Math.round((1 - withPoll / solo1) * 100) : 0
  console.log(`\n结论：后台轮询把前台从 ${solo1} 拖到 ${withPoll} fps（-${drop}%），停掉后回到 ${solo2}。`)
  const ok = withPoll < solo1 * 0.6
  console.log(ok ? 'REPRODUCED 抢占成立 ✅' : 'NOT REPRODUCED 没测出明显抢占 ❌')
  process.exitCode = ok ? 0 : 1
} finally {
  pollStop = true
  try { await manager.stop() } catch { /* 收尾失败不影响结论 */ }
  server.close()
}
