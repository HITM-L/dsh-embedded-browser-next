/**
 * 同标签页守卫的真实验证：点一个 `target="_blank"` 链接，标签页数量不能变，
 * 页面必须就地跳过去。
 *
 * 这是 B 站那次死局的复现：点视频卡片 → 新标签页抢走前台 → 面板那张图的
 * screencast 停住 → 画面定格 → 新标签页既看不见也关不掉。
 *
 *   node test/integration/same-tab.mjs
 */

import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_BROWSER_STREAM_LOG = 'off'
const { BrowserManager } = await import('../../lib/browser.js')

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>guard</title>
<style>body{margin:0;font:16px/1.6 sans-serif;padding:24px}
a{display:block;padding:20px;margin:12px 0;background:#eef;border:1px solid #99c;font-size:18px}
#state{padding:12px;background:#dfd;margin-top:20px}</style></head><body>
<h1>link guard</h1>
<a id="blank" href="/next" target="_blank">open in new tab</a>
<a id="self" href="/next">normal link</a>
<button id="popup" onclick="window.open('/next','_blank')">window.open</button>
<div id="state">home</div>
</body></html>`

const NEXT = `<!doctype html><html><head><meta charset="utf-8"><title>next</title></head>
<body style="font:16px sans-serif;padding:24px"><h1 id="arrived">arrived</h1></body></html>`

const server = http.createServer((req, res) => {
  const body = req.url === '/next' ? NEXT : PAGE
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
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
    profileDir: join(tmpdir(), 'dsh-eb-same-tab'),
  },
  logger: silent,
})

const pageCount = async () => {
  const { targetInfos } = await manager.cdp.send('Target.getTargets')
  return targetInfos.filter((target) => target.type === 'page').length
}

const pageList = async () => {
  const { targetInfos } = await manager.cdp.send('Target.getTargets')
  return targetInfos.filter((target) => target.type === 'page').map((target) => target.url)
}

const evaluate = async (page, expression) => {
  const result = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  return result.result.value
}

const clickSelector = async (page, selector) => {
  const box = await evaluate(page, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (el === null) return null
    const r = el.getBoundingClientRect()
    return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) })
  })()`)
  if (box === null) throw new Error(`no element for ${selector}`)
  const { x, y } = JSON.parse(box)
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
}

try {
  await manager.ensureBrowser()
  await manager.ensureSession('guard', { url: base })
  await manager.activateSession('guard')
  const record = manager.session('guard')
  await sleep(400)

  const before = await pageCount()
  const urlsBefore = await pageList()

  // 1. target="_blank" 的锚点
  await clickSelector(record.page, '#blank')
  await sleep(900)
  const afterAnchor = await pageCount()
  const urlsAfterAnchor = await pageList()
  const urlAfterAnchor = await evaluate(record.page, 'location.href')
  const guardInstalled = await evaluate(record.page, 'window.__dshSameTabGuard === true')

  // 回到首页，再测 window.open
  await record.page.send('Page.navigate', { url: base })
  await sleep(700)
  await clickSelector(record.page, '#popup')
  await sleep(900)
  const afterPopup = await pageCount()
  const urlAfterPopup = await evaluate(record.page, 'location.href')

  // 3. 普通链接仍然正常（守卫不能把正常导航也搞坏）
  await record.page.send('Page.navigate', { url: base })
  await sleep(700)
  await clickSelector(record.page, '#self')
  await sleep(900)
  const afterSelf = await pageCount()
  const urlAfterSelf = await evaluate(record.page, 'location.href')

  const result = {
    urlsBefore,
    urlsAfterAnchor,
    tabsBefore: before,
    tabsAfterBlankAnchor: afterAnchor,
    tabsAfterWindowOpen: afterPopup,
    tabsAfterNormalLink: afterSelf,
    guardInstalled,
    urlAfterBlankAnchor: urlAfterAnchor,
    urlAfterWindowOpen: urlAfterPopup,
    urlAfterNormalLink: urlAfterSelf,
  }
  console.log(JSON.stringify(result, undefined, 2))

  const checks = [
    [guardInstalled === true, '守卫脚本必须真的注入到页面里'],
    [afterAnchor === before, `target=_blank 不能开新标签页（${before} → ${afterAnchor}）`],
    [urlAfterAnchor.endsWith('/next'), `而是就地导航过去（实际 ${urlAfterAnchor}）`],
    [afterPopup === before, `window.open 也不能开新标签页（${before} → ${afterPopup}）`],
    [urlAfterPopup.endsWith('/next'), `window.open 也要就地导航（实际 ${urlAfterPopup}）`],
    [afterSelf === before, '普通链接不应改变标签页数量'],
    [urlAfterSelf.endsWith('/next'), `普通链接必须照常跳转（实际 ${urlAfterSelf}）`],
  ]
  let bad = 0
  for (const [ok, label] of checks) {
    console.log(`${ok ? 'OK   ' : 'FAIL '} ${label}`)
    if (!ok) bad += 1
  }
  console.log(bad === 0 ? '\nPASS 新标签页被就地导航接管' : `\nFAIL ${bad} 项不成立`)
  if (bad > 0) process.exitCode = 1
} finally {
  await manager.stop({ keepProfile: false }).catch(() => {})
  await new Promise((resolve) => server.close(resolve))
}
