/**
 * 按文字点击的守卫。
 *
 * 两件事这里必须盯住：
 *
 *  1. **两份副本不许漂移**。面板的 guest 是裸浏览器脚本（没有构建步骤），
 *     无头那台在 `lib/browser.js`，两边只能各存一份解析脚本和选择器字面量。
 *     它们已经漂过一次：guest 缺 `[onclick]` 与 `[role=menuitem]`，于是同一句话
 *     在面板里搜不到、在无头里能搜到。下面用源码一致性断言把这条路堵死。
 *
 *  2. **分层与去重的语义**。外层容器的 innerText 和内层按钮一模一样，不剔掉
 *     祖先就会把每个套壳按钮都判成 ambiguous；纯展示文字（标题、段落）不该被
 *     盲点，而应报出候选与出路。解析脚本跑在 Chromium 里，这里用假 DOM 把它
 *     拉进 Node 执行，真浏览器那一面交给 `test/integration/click-text.mjs`。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }

const browserSource = readFileSync(new URL('../lib/browser.js', import.meta.url), 'utf8')
const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** Pull a `// #region name` block out of a source file. */
function region(source, name) {
  const start = source.indexOf(`// #region ${name}`)
  const end = source.indexOf(`// #endregion ${name}`)
  assert.ok(start !== -1 && end > start, `region ${name} must exist`)
  return source.slice(start, end)
}

/** Compare blocks without caring how deeply each file indents its copy. */
const unindent = (text) => text.split('\n').map((line) => line.replace(/^\s+/, '')).join('\n').trim()

/** The selector literal each file keeps for itself. */
function selectorIn(source, name) {
  const match = source.match(new RegExp(`const ${name} =\\s*'([^']+)'`))
  assert.ok(match !== null, `${name} must stay a single-quoted literal`)
  return match[1]
}

const probeSource = region(browserSource, 'click-text-probe')
const probeCopy = region(clientSource, 'click-text-probe')
const headlessSelector = selectorIn(browserSource, 'INTERACTIVE_SELECTOR')
const guestSelector = selectorIn(clientSource, 'GUEST_INTERACTIVE')

test('the headless and guest copies of the resolver are the same script', () => {
  assert.equal(
    unindent(probeCopy),
    unindent(probeSource),
    'lib/client.js and lib/browser.js must run the same click-text resolver — change one, change the other',
  )
})

test('both worlds agree on what counts as a control', () => {
  assert.equal(guestSelector, headlessSelector, 'the two interactive-element selectors must stay identical')
})

test('the shared selector covers the markers that had already drifted apart', () => {
  for (const marker of ['[onclick]', '[role=menuitem]', 'input:not([type=hidden])', '[contenteditable=""]', '[contenteditable=true]']) {
    assert.ok(headlessSelector.includes(marker), `selector must keep ${marker}`)
  }
})

// --------------------------------------------------------------------- probe

/**
 * A node for the fake page.
 *
 * `insideClickable` stands in for "some ancestor is a real control": the resolver
 * only asks `closest(...) !== null`, so a truthy answer is all it needs.
 */
function node({ tag = 'div', id = null, text = '', cursor = 'auto', display = 'block', visibility = 'visible', width = 100, height = 20, left = 0, top = 0, insideClickable = false, children = [] } = {}) {
  const attrs = new Map()
  if (id !== null) attrs.set('id', id)
  const self = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id,
    children,
    parentElement: null,
    innerText: '',
    textContent: '',
    style: { display, visibility, cursor },
    getAttribute: (name) => attrs.get(name) ?? null,
    setAttribute: (name, value) => attrs.set(name, String(value)),
    getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
    scrollIntoView: () => {},
    closest: () => (insideClickable ? { tagName: 'A' } : null),
    contains: (other) => other === self || self.descendants().includes(other),
    descendants: () => children.flatMap((child) => [child, ...child.descendants()]),
  }
  for (const child of children) child.parentElement = self
  self.textContent = text + children.map((child) => child.textContent).join('')
  self.innerText = self.textContent
  return self
}

/** Run the real resolver against a fake page. */
function runProbe(needle, { interactive = [], all = [] } = {}) {
  const sandbox = {
    document: {
      querySelectorAll: (selector) => (selector === 'body *' ? all : interactive),
    },
    getComputedStyle: (element) => element.style,
    CSS: { escape: (value) => String(value) },
    console,
  }
  vm.createContext(sandbox)
  const script = probeSource
    .replace('__INTERACTIVE__', () => JSON.stringify(headlessSelector))
    .replace('__WANT__', () => JSON.stringify(needle))
    .replace('__NEEDLE__', () => JSON.stringify(needle.toLowerCase()))
    .replace(/^\/\/ #region click-text-probe\s*/, '')
    .replace(/const CLICK_TEXT_PROBE = `/, '')
    .replace(/`\s*$/, '')
  return JSON.parse(vm.runInContext(script, sandbox, { filename: 'click-text-probe.js' }))
}

test('a span styled as a button is found in the fallback layer', () => {
  const span = node({ tag: 'span', id: 'account', text: '新建账户', cursor: 'pointer' })
  const found = runProbe('新建账户', { interactive: [], all: [span] })
  assert.equal(found.ok, true)
  assert.equal(found.match, 'fallback')
  assert.equal(found.tag, 'span')
  assert.equal(found.matches, 1)
  assert.equal(found.x, 50)
  assert.equal(found.y, 10)
})

test('a wrapper that repeats the button text is not a second candidate', () => {
  const span = node({ tag: 'span', id: 'inner', text: '新建账户', cursor: 'pointer' })
  const wrapper = node({ tag: 'div', id: 'wrap', children: [span] })
  const found = runProbe('新建账户', { interactive: [], all: [wrapper, span] })
  assert.equal(found.ok, true)
  assert.equal(found.matches, 1, `外层容器不该被算成第二个候选: ${JSON.stringify(found)}`)
  assert.equal(found.ambiguous, undefined)
  assert.equal(found.tag, 'span', '最内层才是按钮')
})

test('two independent matches are reported as ambiguous with their selectors', () => {
  const first = node({ tag: 'span', id: 'a', text: '重复操作', cursor: 'pointer' })
  const second = node({ tag: 'span', id: 'b', text: '重复操作', cursor: 'pointer' })
  const found = runProbe('重复操作', { interactive: [], all: [first, second] })
  assert.equal(found.matches, 2)
  assert.equal(found.ambiguous, true)
  assert.deepEqual(found.candidates.map((one) => one.selector), ['#a', '#b'])
})

test('semantic controls win over a heading that says the same thing', () => {
  const heading = node({ tag: 'h2', id: 'heading', text: '同名标题' })
  const button = node({ tag: 'button', id: 'same', text: '同名标题', insideClickable: true })
  const found = runProbe('同名标题', { interactive: [button], all: [heading, button] })
  assert.equal(found.match, 'semantic')
  assert.equal(found.tag, 'button', '标题不许抢走这次点击')
})

test('an exact label beats an earlier partial one', () => {
  const partial = node({ tag: 'span', id: 'old', text: '新建账户（旧版）', cursor: 'pointer' })
  const exact = node({ tag: 'span', id: 'new', text: '新建账户', cursor: 'pointer' })
  const found = runProbe('新建账户', { interactive: [], all: [partial, exact] })
  assert.equal(found.tag, 'span')
  assert.equal(found.matches, 1)
  assert.equal(found.candidates, undefined, '精确命中时不该报候选')
})

test('pure display text is reported instead of being clicked blind', () => {
  const paragraph = node({ tag: 'p', id: 'plain', text: '重置密码' })
  const found = runProbe('重置密码', { interactive: [], all: [paragraph] })
  assert.equal(found.ok, false)
  assert.equal(found.match, 'fallback')
  assert.match(found.reason, /no clickable element matching/)
  assert.match(found.reason, /looks clickable/, '要说清是"看着不可点"而不是"没找到"')
  assert.match(found.reason, /#plain/, '要给出候选选择器')
  assert.equal(found.candidates[0].selector, '#plain')
})

test('hidden elements are not candidates', () => {
  const ghost = node({ tag: 'span', id: 'ghost', text: '隐藏按钮', cursor: 'pointer', display: 'none' })
  const found = runProbe('隐藏按钮', { interactive: [], all: [ghost] })
  assert.equal(found.ok, false)
  assert.equal(found.match, 'none')
  assert.match(found.reason, /nothing visible/)
})

// ------------------------------------------------------------------ plumbing

/** A manager whose page answers the resolver without a browser. */
function stubbed(answer, { hit = { hit: 'span' } } = {}) {
  const manager = new BrowserManager({ config: {}, logger: silent })
  const calls = []
  manager.pageFor = async () => ({
    evaluate: async () => JSON.stringify(answer),
    send: async (method, params) => calls.push({ method, params }),
  })
  manager.hitTest = async () => hit
  return { manager, calls }
}

test('the headless path clicks the resolved centre and reports the same shape as the panel', async () => {
  const { manager, calls } = stubbed({ ok: true, match: 'fallback', tag: 'span', label: '新建账户', x: 40, y: 60, matches: 1 })
  const got = await manager.clickText('s', '新建账户')

  assert.equal(got.found, true)
  assert.equal(got.match, 'fallback')
  assert.equal(got.tag, 'span')
  assert.equal(got.matches, 1)
  assert.equal(got.ambiguous, undefined)
  assert.equal(got.verified, true)
  assert.equal(got.hit, 'span')

  const pressed = calls.find((call) => call.params?.type === 'mousePressed')
  assert.equal(pressed.params.x, 40)
  assert.equal(pressed.params.y, 60)
})

test('ambiguity travels back to the caller', async () => {
  const candidates = [{ tag: 'span', label: '重复操作', selector: '#a' }, { tag: 'span', label: '重复操作', selector: '#b' }]
  const { manager } = stubbed({ ok: true, match: 'fallback', tag: 'span', label: '重复操作', x: 1, y: 2, matches: 2, ambiguous: true, candidates })
  const got = await manager.clickText('s', '重复操作')
  assert.equal(got.matches, 2)
  assert.equal(got.ambiguous, true)
  assert.deepEqual(got.candidates, candidates)
})

test('a refusal is raised with the resolver\'s own words', async () => {
  const { manager } = stubbed({ ok: false, match: 'fallback', reason: 'no clickable element matching "重置密码" — the page shows 1 matching text(s) (p #plain) but none of them looks clickable; pass selector or x/y instead' })
  await assert.rejects(() => manager.clickText('s', '重置密码'), /looks clickable/)
})

test('an empty needle is refused before any page work', async () => {
  const { manager } = stubbed({ ok: true })
  await assert.rejects(() => manager.clickText('s', '   '), /needs some text/)
})
