/**
 * 跨域 iframe 的端到端验证：真浏览器、真输入、真页面。
 *
 * 要证明的是三件事，缺一条这个能力就等于没做：
 *   1. snapshot 把 iframe 报出来（矩形 + 来源），并说明跨域读不到；
 *   2. clickPoint 用真实输入点进去，跨域 iframe 里的事件真的触发；
 *   3. typePoint 点进去之后还能输入，值真的进了 iframe 里的字段。
 *
 *   FIXTURE_PORT=8991 node test/fixtures/serve.mjs   # 另一个终端
 *   node test/integration/cross-origin.mjs
 *
 * 也可以不带参数直接跑：脚本自己起一个临时服务器（推荐，不会撞端口）。
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const root = join(import.meta.dirname, '..', 'fixtures')

const server = http.createServer(async (req, res) => {
  const name = req.url === '/frame-inner.html' ? 'frame-inner.html' : 'frame-outer.html'
  try {
    const body = await readFile(join(root, name))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const profile = mkdtempSync(join(tmpdir(), 'dsh-eb-xorigin-'))
const manager = new BrowserManager({
  config: {
    mode: 'headless',
    idleShutdownMinutes: 0,
    viewport: '1440x900',
    renderScale: 1,
    fitPanelAspect: false,
    profileDir: profile,
  },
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let exitCode = 0
try {
  await manager.ensureBrowser()
  await manager.ensureSession('xo', { url: `http://127.0.0.1:${port}/frame-outer.html` })
  await manager.activateSession('xo')
  // 试验：headless 下页面默认「不可见」，有文献说 OOPIF 的输入会被丢掉；
  // 打开焦点模拟看能不能把那个偶发失败按住（测完决定要不要进插件本体）。
  await check('打开焦点模拟', async () => {
    const page = await manager.pageFor('xo')
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    return 'enabled'
  })
  await sleep(600)

  const snap = await check('snapshot 报出跨域 iframe', async () => {
    const value = await manager.snapshot('xo', { maxElements: 20 })
    assert.ok(Array.isArray(value.frames) && value.frames.length >= 1, `snapshot 里没有 frames: ${JSON.stringify(value.frames)}`)
    const frame = value.frames[0]
    assert.equal(frame.origin, `http://localhost:${port}`, '来源应当是另一台主机名')
    assert.equal(frame.readable, false, '跨域 frame 不该被标成可读')
    assert.ok(frame.w > 0 && frame.h > 0, '应当带上矩形')
    return frame
  })

  const frame = snap ?? { x: 0, y: 120, w: 400, h: 260 }

  await check('顶层 JS 确实读不进 iframe', async () => {
    const seen = await manager.evaluate('xo', "document.querySelector('#pay') === null")
    assert.equal(seen, true, '顶层不该看到 iframe 里的按钮')
  })

  // iframe 内按钮中心 (180, 82)，加上 frame 自己的位置
  const payPoint = { x: frame.x + 180, y: frame.y + 82 }
  await check('按坐标点进跨域 iframe', async () => {
    const trace = []
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const clicked = await manager.clickPoint('xo', payPoint)
      assert.equal(clicked.inFrame, true, `返回值应当说明点落在 frame 上: ${JSON.stringify(clicked)}`)
      await sleep(350)
      const hits = await manager.evaluate('xo', "document.querySelector('#hits').textContent")
      if (hits === '1') return { point: payPoint, attempts: attempt }
      // 失败时把能拿到的证据都记下来：frame 里收到过鼠标事件没有（路由问题），
      // 以及顶层 elementFromPoint 认为这个点是哪个元素（落点问题）。
      trace.push({
        attempt,
        hitReport: clicked,
        hits,
        downs: await manager.evaluate('xo', "document.querySelector('#downs').textContent"),
        topHit: await manager.evaluate(
          'xo',
          `(() => { const n = document.elementFromPoint(${payPoint.x}, ${payPoint.y}); return n === null ? null : n.tagName.toLowerCase(); })()`,
        ),
      })
    }
    throw new Error(`点了 3 次，iframe 里的按钮始终没收到点击；诊断 ${JSON.stringify(trace)}`)
  })

  const typePoint = { x: frame.x + 180, y: frame.y + 135 }
  await check('按坐标点进 iframe 并输入', async () => {
    await manager.typePoint('xo', typePoint, 'hello')
    await sleep(350)
    const typed = await manager.evaluate('xo', "document.querySelector('#typed').textContent")
    assert.equal(typed, 'hello', `iframe 里的输入框没收到文本: ${JSON.stringify(typed)}`)
    return typed
  })

  await check('越界坐标直接报错，不静默点空', async () => {
    await assert.rejects(() => manager.clickPoint('xo', { x: 5000, y: 5000 }), /outside the .* viewport/)
  })

  await check('hover 坐标也落在 frame 上', async () => {
    const hovered = await manager.hoverPoint('xo', payPoint)
    assert.equal(hovered.inFrame, true)
  })

  const failed = results.filter((entry) => entry.ok !== true)
  if (failed.length > 0) exitCode = 1
  console.log(`\n${results.length - failed.length}/${results.length} 通过`)
} catch (error) {
  console.error(`✗ 环境错误: ${error.message}`)
  exitCode = 2
} finally {
  await manager.stop({ keepProfile: false }).catch(() => {})
  server.close()
}

process.exit(exitCode)
