/**
 * 视口高度上限的真实验证：一个「滚到底才加载」的页面，在面板那种又高又窄的
 * 比例下，还滚不滚得动。
 *
 * 这是 B 站那次故障的复现：面板比例 0.66（高/宽 1.5），旧代码把视口拉成
 * 1440×1726，页面文档高度正好等于视口高度 → `maxScroll = 0` → 滚轮无事可做 →
 * 懒加载的滚动处理器永远不触发 → 底下一直是骨架屏。
 *
 *   node test/integration/viewport-fit.mjs
 */

import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { BrowserManager } = await import('../../lib/browser.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }

/** 初始只渲染一屏，滚到底才追加下一批——和真实信息流一个行为。 */
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>feed</title>
<style>body{margin:0;font:15px/1.6 sans-serif;background:#fff}
.card{height:200px;padding:12px;border-bottom:1px solid #ddd;box-sizing:border-box}
.card:nth-child(3n){background:#eef}.card:nth-child(3n+1){background:#fee}
#sentinel{height:40px;text-align:center;color:#888}
</style></head><body>
<div id="list"></div><div id="sentinel">loading…</div>
<script>
let batch = 0
const list = document.getElementById('list')
function addBatch() {
  batch += 1
  for (let i = 0; i < 6; i += 1) {
    const d = document.createElement('div')
    d.className = 'card'
    d.textContent = 'card ' + batch + '.' + i + ' ' + 'lorem ipsum dolor sit amet '.repeat(4)
    list.appendChild(d)
  }
}
// 先塞够一屏多一点，再靠滚动追加
addBatch(); addBatch()
window.addEventListener('scroll', () => {
  const nearBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 200
  if (nearBottom) addBatch()
})
</script></body></html>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/`

const manager = new BrowserManager({
  config: {
    mode: 'headless',
    idleShutdownMinutes: 0,
    viewport: '1440x900',
    renderScale: 1,
    fitPanelAspect: true,
    maxViewportHeight: 1000,
    profileDir: join(tmpdir(), 'dsh-eb-viewport-fit'),
  },
  logger: silent,
})

const metrics = (page) =>
  page.send('Runtime.evaluate', {
    expression: `JSON.stringify({
      innerH: window.innerHeight,
      innerW: window.innerWidth,
      docH: document.documentElement.scrollHeight,
      maxScroll: document.documentElement.scrollHeight - window.innerHeight,
      scrollY: window.scrollY,
      cards: document.querySelectorAll('.card').length
    })`,
    returnByValue: true,
  }).then((result) => JSON.parse(result.result.value))

const wheel = (page, dy) =>
  page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 400, deltaX: 0, deltaY: dy, modifiers: 0 })

try {
  await manager.ensureBrowser()
  await manager.ensureSession('vf', { url })
  await manager.activateSession('vf')
  const record = manager.session('vf')
  await new Promise((resolve) => setTimeout(resolve, 400))

  const before = await metrics(record.page)

  // 面板报一个又高又窄的比例（宽/高 = 0.66 → 旧代码会要 2181px 高）
  const applied = await manager.fitViewport('vf', 0.66)
  await new Promise((resolve) => setTimeout(resolve, 400))
  const shaped = await metrics(record.page)

  // 真滚几轮，看懒加载有没有被触发
  for (let i = 0; i < 12; i += 1) {
    await wheel(record.page, 400)
    await new Promise((resolve) => setTimeout(resolve, 90))
  }
  await new Promise((resolve) => setTimeout(resolve, 400))
  const scrolled = await metrics(record.page)

  const result = {
    applied,
    before: { innerH: before.innerH, maxScroll: before.maxScroll },
    shaped: { innerH: shaped.innerH, docH: shaped.docH, maxScroll: shaped.maxScroll },
    afterScroll: { scrollY: scrolled.scrollY, cards: scrolled.cards, maxScroll: scrolled.maxScroll },
  }
  console.log(JSON.stringify(result, undefined, 2))

  const checks = [
    [applied.height <= 1000, `视口高度必须被上限压住（实际 ${applied.height}）`],
    [shaped.innerH <= 1000, `页面 innerHeight 不能超过上限（实际 ${shaped.innerH}）`],
    [shaped.maxScroll > 100, `页面必须有可滚动空间（实际 ${shaped.maxScroll}px）`],
    [scrolled.scrollY > 0, `滚轮必须真的滚动（scrollY=${scrolled.scrollY}）`],
    [scrolled.cards > (shaped.cards ?? 0), '懒加载必须被滚动触发（卡片变多）'],
  ]
  let bad = 0
  for (const [ok, label] of checks) {
    console.log(`${ok ? 'OK   ' : 'FAIL '} ${label}`)
    if (!ok) bad += 1
  }
  console.log(bad === 0 ? '\nPASS 视口高度上限修好了「滚不动 + 不加载」' : `\nFAIL ${bad} 项不成立`)
  if (bad > 0) process.exitCode = 1
} finally {
  await manager.stop({ keepProfile: false }).catch(() => {})
  await new Promise((resolve) => server.close(resolve))
}
