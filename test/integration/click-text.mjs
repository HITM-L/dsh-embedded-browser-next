/**
 * 按文字点击的端到端验证：真浏览器、真输入、真页面。
 *
 * 起因（2026-11-30，主人亲见）：`browser_embedded_click({text:"新建账户"})` 报
 * `no clickable element matching`，而页面上的 `span.account-btn` 明明可以点。
 * 根因是搜索只走"语义控件白名单"，`<span>`/`<div>` 做的按钮从来没进过集合。
 *
 * 这份脚本要证明的是五件事，缺一条这个修复就等于没做：
 *   1. 语义控件的行为没变（第 1 层优先）；
 *   2. `span` / `div` 做的按钮能按文字点中（本次主场景）；
 *   3. 外层容器套内层按钮不会被判成 ambiguous；
 *   4. 同名多个时报告 ambiguous + candidates，并点文档顺序第一个；
 *   5. 纯展示文字（标题/段落）**不被盲点**，而是报出候选与出路。
 *
 *   node test/integration/click-text.mjs
 *
 * 脚本自己起临时服务器（不撞端口），用临时 profile，跑完自己清理。
 *
 * 冷启动时 `Page.enable` 偶发超时（本机实测一次），重跑即可——那不是代码问题。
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
  try {
    const body = await readFile(join(root, 'click-text.html'))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const profile = mkdtempSync(join(tmpdir(), 'dsh-eb-clicktext-'))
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

let setupFailed = false
try {
  await manager.ensureBrowser()
  await manager.ensureSession('ct', { url: `http://127.0.0.1:${port}/click-text.html` })
  await manager.activateSession('ct')
  await sleep(500)

  const logText = () => manager.evaluate('ct', "document.getElementById('log').textContent")
  const reset = () => manager.evaluate('ct', "document.getElementById('log').textContent = '尚未点击'")

  await check('语义控件仍走第 1 层，行为不变', async () => {
    await reset()
    const got = await manager.clickText('ct', '真实按钮')
    assert.equal(got.match, 'semantic', `应当落在第 1 层: ${JSON.stringify(got)}`)
    assert.equal(got.matches, 1)
    assert.equal(got.tag, 'button')
    await sleep(300)
    assert.equal(await logText(), 'real', '页面没收到点击')
    return { layer: got.match, tag: got.tag }
  })

  await check('span 做的按钮（本次修复的主场景）', async () => {
    await reset()
    const got = await manager.clickText('ct', '新建账户')
    assert.equal(got.match, 'fallback', `应当落到第 2 层兜底: ${JSON.stringify(got)}`)
    assert.equal(got.tag, 'span')
    await sleep(300)
    assert.equal(await logText(), 'span-btn', 'span 的 click 监听没被触发')
    return { layer: got.match, tag: got.tag, matches: got.matches }
  })

  await check('div 做的按钮', async () => {
    await reset()
    const got = await manager.clickText('ct', '新建股票')
    assert.equal(got.tag, 'div')
    await sleep(300)
    assert.equal(await logText(), 'div-btn')
    return { tag: got.tag, matches: got.matches }
  })

  await check('外层容器套内层按钮：命中数是 1，不是 ambiguous', async () => {
    await reset()
    const got = await manager.clickText('ct', '嵌套按钮')
    assert.equal(got.matches, 1, `外层容器不该被算成第二个候选: ${JSON.stringify(got)}`)
    assert.equal(got.ambiguous, undefined, '单命中不该带 ambiguous')
    assert.equal(got.tag, 'span')
    await sleep(300)
    assert.equal(await logText(), 'nested')
    return { matches: got.matches }
  })

  await check('同名两个：报 ambiguous + candidates，点文档顺序第一个', async () => {
    await reset()
    const got = await manager.clickText('ct', '重复操作')
    assert.equal(got.matches, 2, `应当数到 2 个: ${JSON.stringify(got)}`)
    assert.equal(got.ambiguous, true)
    assert.ok(Array.isArray(got.candidates) && got.candidates.length === 2, 'candidates 必须带回来')
    assert.equal(got.candidates[0].selector, '#dup-a', '第一个候选应当是文档顺序第一个')
    await sleep(300)
    assert.equal(await logText(), 'dup-a')
    return { matches: got.matches, candidates: got.candidates.map((one) => one.selector) }
  })

  await check('纯展示文字不盲点，报出候选与出路', async () => {
    await reset()
    await assert.rejects(
      () => manager.clickText('ct', '重置密码'),
      (error) => {
        assert.match(error.message, /no clickable element matching/)
        assert.match(error.message, /looks clickable/, `错误里要说清"看着不可点": ${error.message}`)
        assert.match(error.message, /#plain/, '错误里要给出候选选择器')
        return true
      },
    )
    await sleep(300)
    assert.equal(await logText(), '尚未点击', '绝不能盲点展示文字')
  })

  await check('标题与按钮同名：第 1 层优先，标题不搅局', async () => {
    await reset()
    const got = await manager.clickText('ct', '同名标题')
    assert.equal(got.match, 'semantic', `标题不该抢走这次点击: ${JSON.stringify(got)}`)
    assert.equal(got.tag, 'button')
    await sleep(300)
    assert.equal(await logText(), 'same-name', '点到标题上去了')
    return { layer: got.match, tag: got.tag }
  })

  await check('隐藏元素不命中', async () => {
    await assert.rejects(() => manager.clickText('ct', '隐藏按钮'), /no clickable element matching/)
  })
} catch (error) {
  setupFailed = true
  console.log(`FAIL setup: ${error.message}`)
}

await manager.stop().catch(() => {})
server.close()

const failed = results.filter((one) => one.ok !== true)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 && setupFailed === false ? 0 : 1)
