/**
 * 独立窗口（甲）：Windows/macOS 上的 `mode: "headed"`。
 *
 * 要证明的是四件事：
 *   1. 起来的是 headed，而且命令行里**没有** `--headless`；
 *   2. 屏幕上真的有一个窗口（CDP 的 Browser.getWindowForTarget 给出真实 bounds）；
 *   3. 视口跟着窗口走（没有 Emulation 固定 1440×900），点击/输入照常可用；
 *   4. 截图能拿到东西。
 *
 *   node test/integration/headed-window.mjs
 *
 * 会短暂弹出一个 Edge 窗口（这就是被测对象），结束时关掉。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>headed-window</title>
<style>body{margin:0;font:16px system-ui} #big{padding:40px}</style></head>
<body><div id="big">
<button id="go" onclick="document.querySelector('#out').textContent='clicked'">GO</button>
<input id="field" placeholder="type here">
<div id="out"></div>
</div></body></html>`

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

const profile = mkdtempSync(join(tmpdir(), 'dsh-eb-headed-'))
const manager = new BrowserManager({
  config: { mode: 'headed', idleShutdownMinutes: 0, viewport: '1280x800', renderScale: 1, fitPanelAspect: false, profileDir: profile },
  logger: silent,
})

const results = []
const check = async (name, fn) => {
  try {
    const value = await fn()
    results.push({ name, ok: true })
    console.log(`ok   ${name}${value === undefined ? '' : ` → ${JSON.stringify(value)}`}`)
    return value
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
    console.log(`FAIL ${name}: ${error.message}`)
    return undefined
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let exitCode = 0
try {
  await manager.ensureBrowser()

  await check('起来的是 headed', async () => {
    const status = await manager.status()
    assert.equal(status.mode, 'headed', `status.mode = ${status.mode}`)
    return status.mode
  })

  await check('真实命令行里没有 --headless', async () => {
    const pid = manager.chrome?.pid
    assert.ok(pid, 'browser process is not running')
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync('powershell', [
      '-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
    ], { encoding: 'utf8' })
    assert.ok(!/--headless/.test(out), `command line still has --headless: ${out.slice(0, 200)}`)
    return 'no --headless'
  })

  await manager.ensureSession('win', { url: base })
  await manager.activateSession('win')
  await sleep(800)

  await check('屏幕上真有一个窗口', async () => {
    const page = await manager.pageFor('win')
    const targetId = page.targetId ?? page.target?.id
    const target = targetId ?? (await page.send('Target.getTargetInfo')).targetInfo.targetId
    const info = await page.send('Browser.getWindowForTarget', targetId === undefined ? {} : { targetId: target })
    assert.ok(info?.bounds?.width > 200, `window bounds look empty: ${JSON.stringify(info?.bounds)}`)
    assert.ok(info?.bounds?.height > 200, `window bounds look empty: ${JSON.stringify(info?.bounds)}`)
    return { bounds: info.bounds, windowState: info.bounds.windowState ?? 'normal' }
  })

  await check('视口跟着窗口走（没有被固定成 1280x800）', async () => {
    const info = await manager.pageInfo('win')
    const viewport = info?.viewport ?? {}
    // 窗口外框比视口大（标题栏+边框）；这里只要求「不是配置里那个 emulation 尺寸」。
    assert.ok(viewport.width > 0 && viewport.height > 0, 'no viewport reported')
    assert.notEqual(`${viewport.width}x${viewport.height}`, '1280x800', 'viewport is still the pinned emulation size')
    return viewport
  })

  await check('点击和输入照常', async () => {
    await manager.clickSelector('win', '#go')
    await sleep(200)
    const out = await manager.readElement('win', '#out', 'text')
    // readElement 回的是 {ok, what, count, tag, result}，文本在 result 里。
    assert.match(String(out?.result), /clicked/, `#out = ${JSON.stringify(out)}`)
    await manager.type('win', { selector: '#field' }, 'heavy')
    await sleep(200)
    const value = await manager.readElement('win', '#field', 'value')
    assert.equal(String(value?.result), 'heavy', `#field = ${JSON.stringify(value)}`)
    return 'click + type ok'
  })

  await check('截图是 CSS 像素（不被系统缩放放大），模型才能按图点准', async () => {
    const shot = await manager.screenshot('win')
    const bytes = shot.data
    assert.ok(bytes.length > 1000, `screenshot is ${bytes.length} bytes`)
    assert.equal(bytes.readUInt32BE(12), 0x49484452, 'not a PNG IHDR')
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    const viewport = (await manager.pageInfo('win'))?.viewport ?? {}
    assert.ok(Math.abs(width - viewport.width) <= 1, `screenshot is ${width}px wide but the page is ${viewport.width} CSS px`)
    assert.ok(Math.abs(height - viewport.height) <= 1, `screenshot is ${height}px tall but the page is ${viewport.height} CSS px`)
    return `${width}x${height} = CSS ${viewport.width}x${viewport.height}`
  })

  await check('用户改窗口大小后：视口、截图、点击都跟着走', async () => {
    const page = await manager.pageFor('win')
    const targetId = page.targetId ?? page.target?.id
    const win = await page.send('Browser.getWindowForTarget', targetId === undefined ? {} : { targetId })
    await page.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { width: 1000, height: 700 } })
    await sleep(900)
    const info = await manager.pageInfo('win')
    const viewport = info?.viewport ?? {}
    assert.ok(viewport.width >= 900 && viewport.width <= 1000, `viewport width did not follow the resize: ${JSON.stringify(viewport)}`)
    assert.ok(viewport.height >= 500 && viewport.height <= 700, `viewport height did not follow the resize: ${JSON.stringify(viewport)}`)
    assert.notEqual(`${viewport.width}x${viewport.height}`, '1418x809', 'viewport is still the old window size')
    const shot = await manager.screenshot('win')
    const shotWidth = shot.data.readUInt32BE(16)
    const shotHeight = shot.data.readUInt32BE(20)
    assert.ok(Math.abs(shotWidth - viewport.width) <= 1, `screenshot is ${shotWidth}px wide, page is ${viewport.width} CSS px`)
    assert.ok(Math.abs(shotHeight - viewport.height) <= 1, `screenshot is ${shotHeight}px tall, page is ${viewport.height} CSS px`)
    await manager.clickSelector('win', '#go')
    await sleep(250)
    const out = await manager.readElement('win', '#out', 'text')
    assert.match(String(out?.result), /clicked/, 'a click after the resize missed its target')
    return `viewport ${viewport.width}x${viewport.height}, click still lands`
  })

  const failed = results.filter((entry) => entry.ok !== true)
  if (failed.length > 0) exitCode = 1
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
} catch (error) {
  console.error(`✗ environment error: ${error.message}`)
  exitCode = 2
} finally {
  await manager.stop({ keepProfile: false }).catch(() => {})
  server.close()
}

process.exit(exitCode)
