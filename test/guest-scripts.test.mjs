/**
 * Guards for the scripts that run *inside* the panel's guest.
 *
 * These are the one part of the plugin that no Node test can exercise for free —
 * they only ever run inside Chromium, so a mistake in them surfaces as a wrong
 * answer from a live page rather than as a stack trace. Three of them were wrong
 * when this file was written:
 *
 *  - the inventory stopped at `maxElements` and never said so, so "15 elements"
 *    was indistinguishable from "this page has 15 elements";
 *  - `scroll direction=top` fell through the signed-offset branch and scrolled
 *    *down* one page, reporting success;
 *  - `press key=ArrowDown` handed Electron a key name outside its accelerator
 *    table (`ArrowDown` instead of `Down`) and the page never moved.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** The selector the guest script is built around; kept in step with client.js. */
const INTERACTIVE =
  'a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=tab],[contenteditable=""],[contenteditable=true]'

/**
 * Pull `GUEST_SNAPSHOT_JS` out of client.js and turn it into runnable script text.
 *
 * The one interpolation it contains is the interactive-element selector, which is
 * a constant in the same file — substituting it here keeps this test reading the
 * real template instead of a copy that can drift.
 */
function snapshotScript(limit, textLimit, options = {}) {
  const marker = 'const GUEST_SNAPSHOT_JS = `'
  const start = source.indexOf(marker) + marker.length
  const end = source.indexOf('})()`', start) + 4
  assert.ok(start > marker.length && end > start, 'GUEST_SNAPSHOT_JS must still be a template literal')
  return source
    .slice(start, end)
    .replace('${JSON.stringify(GUEST_INTERACTIVE)}', JSON.stringify(INTERACTIVE))
    .replace('__LIMIT__', String(limit))
    .replace('__OFFSET__', String(options.offset ?? 0))
    .replace('__FLOOR__', String(options.floor ?? 80))
    .replace('__CAP__', String(options.cap ?? 240))
    .replace('__BUDGET__', String(options.budget ?? 12000))
    .replace('__TEXT__', String(textLimit))
}

/** One node of a fake page. */
function node({ label = '', tag = 'a', top = 0, left = 0, width = 100, height = 20, display = 'block', visibility = 'visible', id = null, href = null, value, disabled = false } = {}) {
  const attributes = new Map()
  if (id !== null) attributes.set('id', id)
  if (href !== null) attributes.set('href', href)
  return {
    tagName: tag.toUpperCase(),
    innerText: label,
    textContent: label,
    value,
    disabled,
    isContentEditable: false,
    style: { display, visibility },
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, next) => attributes.set(name, String(next)),
    removeAttribute: (name) => attributes.delete(name),
    getBoundingClientRect: () => ({ left, top, width, height, right: left + width, bottom: top + height }),
  }
}

/**
 * Run the real inventory script against a fake page.
 *
 * @param nodes - the page's elements.
 * @param limit - `__LIMIT__`; `0` means "let the script size it".
 * @param options - `offset`, `floor`, `cap`, `budget`.
 */
function runSnapshot(nodes, limit, options = {}) {
  const sandbox = {
    document: {
      querySelectorAll: () => nodes,
      body: { innerText: 'hello page' },
      title: 'fake',
    },
    location: { href: 'https://example.test/' },
    getComputedStyle: (element) => element.style,
    CSS: { escape: (value) => String(value) },
    innerWidth: 1280,
    innerHeight: 800,
    console,
  }
  vm.createContext(sandbox)
  return vm.runInContext(snapshotScript(limit, 200, options), sandbox, { filename: 'guest-snapshot.js' })
}

test('the inventory honours maxElements and still reports how much it left out', () => {
  const page = [
    node({ label: 'one' }),
    node({ label: 'two' }),
    node({ label: 'three' }),
    node({ label: 'four' }),
    node({ label: 'five' }),
    node({ label: 'hidden-by-style', display: 'none' }),
    node({ label: 'hidden-by-visibility', visibility: 'hidden' }),
    node({ label: 'zero-size', width: 0, height: 0 }),
  ]

  const capped = runSnapshot(page, 2)
  assert.equal(capped.elements.length, 2, 'the caller asked for two elements and gets two')
  assert.equal(capped.total, 5, 'but it is told the page has five it can operate')
  // `Array.from` first: the script ran in another vm context, so its arrays have a
  // different prototype and a strict deep-equal would refuse them on that alone.
  assert.deepEqual(
    Array.from(capped.elements, (element) => element.label),
    ['one', 'two'],
  )

  const wide = runSnapshot(page, 80)
  assert.equal(wide.elements.length, 5)
  assert.equal(wide.total, 5)
})

test('a long page is sized by its own length, between the floor and the cap', () => {
  const page = Array.from({ length: 300 }, (_, index) => node({ label: `item-${index}` }))
  const auto = runSnapshot(page, 0)
  assert.equal(auto.elements.length, 240, 'the cap holds on a page with 300')
  assert.equal(auto.total, 300)
  assert.equal(auto.more, true)

  const small = runSnapshot(page.slice(0, 30), 0)
  assert.equal(small.elements.length, 30, 'a page that fits is returned whole')
  assert.equal(small.more, false)
})

test('offset pages through the inventory instead of ending it', () => {
  const page = Array.from({ length: 5 }, (_, index) => node({ label: `n${index}` }))
  const second = runSnapshot(page, 2, { offset: 2 })
  assert.deepEqual(Array.from(second.elements, (element) => element.label), ['n2', 'n3'])
  assert.equal(second.offset, 2)
  assert.equal(second.more, true)

  const tail = runSnapshot(page, 2, { offset: 4 })
  assert.deepEqual(Array.from(tail.elements, (element) => element.label), ['n4'])
  assert.equal(tail.more, false)

  const past = runSnapshot(page, 2, { offset: 99 })
  assert.equal(past.elements.length, 0, 'past the end is empty, not an error')
})

test('being on screen is marked, never promoted', () => {
  // Reordering was tried and removed: it looks helpful until you page, at which
  // point the promoted run is listed twice and whatever it skipped is never listed.
  const below = Array.from({ length: 3 }, (_, index) => node({ label: `below-${index}`, top: 2000 }))
  const visible = Array.from({ length: 3 }, (_, index) => node({ label: `visible-${index}`, top: 10 }))
  const result = runSnapshot([...below, ...visible], 4)
  assert.deepEqual(
    Array.from(result.elements, (element) => element.label),
    ['below-0', 'below-1', 'below-2', 'visible-0'],
    'document order is untouched',
  )
  assert.deepEqual(
    Array.from(result.elements, (element) => element.onScreen === true),
    [false, false, false, true],
    'and the caller is told which ones a person can see',
  )
})

test('paging walks document order exactly once', () => {
  const visible = Array.from({ length: 2 }, (_, index) => node({ label: `visible-${index}`, top: 10 }))
  const below = Array.from({ length: 6 }, (_, index) => node({ label: `below-${index}`, top: 2000 }))
  const page = [...below, ...visible]
  const first = runSnapshot(page, 4)
  assert.deepEqual(
    Array.from(first.elements, (element) => element.label),
    ['below-0', 'below-1', 'below-2', 'below-3'],
  )
  const second = runSnapshot(page, 4, { offset: 4 })
  assert.deepEqual(
    Array.from(second.elements, (element) => element.label),
    ['below-4', 'below-5', 'visible-0', 'visible-1'],
  )
})

test('the character budget cuts before the count does, but never to nothing', () => {
  const page = Array.from({ length: 200 }, () => node({ label: 'x'.repeat(120) }))
  const result = runSnapshot(page, 0, { budget: 1200 })
  assert.ok(result.elements.length > 0, 'at least one element always comes back')
  assert.ok(result.elements.length < 200, `the budget must cut, got ${result.elements.length}`)
  assert.equal(result.more, true)
})

test('indices are dense and match the stamp written on the element', () => {
  const first = node({ label: 'a' })
  const second = node({ label: 'b' })
  const result = runSnapshot([node({ label: 'hidden', display: 'none' }), first, second], 80)
  assert.deepEqual(Array.from(result.elements, (element) => element.index), [0, 1])
  assert.equal(first.getAttribute('data-deb-index'), '0', 'element N must be findable again by N')
  assert.equal(second.getAttribute('data-deb-index'), '1')
})

test('press speaks the accelerator vocabulary sendInputEvent accepts', () => {
  // Electron's table has Up/Down/Left/Right; the tool description promises
  // ArrowUp/ArrowDown/..., so the guest has to translate.
  for (const [asked, sent] of [
    ['ArrowDown', 'Down'],
    ['arrowup', 'Up'],
    ['ArrowLeft', 'Left'],
    ['PageDown', 'PageDown'],
    ['Enter', 'Enter'],
    ['Escape', 'Escape'],
    ['Space', 'Space'],
    ['Tab', 'Tab'],
    ['Backspace', 'Backspace'],
    ['Delete', 'Delete'],
    ['Home', 'Home'],
    ['End', 'End'],
  ]) {
    const expects = `'${sent}'`
    const alias = new RegExp(`\\b${asked.toLowerCase()}: (${expects.replace(/'/g, "'")})`, 'i')
    assert.match(source, alias, `${asked} must map to ${sent}`)
  }
})

/**
 * Pull `DOWNLOAD_HOOK_JS` out of client.js and run it for real.
 *
 * The hook is the only part of the download path that cannot be reached from Node
 * otherwise: it lives in the page, it decides whether a click is a download, and it
 * is what turns the site's cookies into bytes. A syntax error or a wrong selector in
 * there would look exactly like "downloads are still broken".
 */
function runDownloadHook() {
  const marker = 'const DOWNLOAD_HOOK_JS = `'
  const start = source.indexOf(marker) + marker.length
  // The script ends with `return 'fresh'` and then the template's closing backtick;
  // searching for a bare `})()` would stop early at the async IIFE inside it.
  const tail = source.indexOf("return 'fresh'", start)
  const end = source.indexOf('`', tail) + 1
  assert.ok(start > marker.length && tail > start && end > tail, 'DOWNLOAD_HOOK_JS must still be a template literal')
  const script = source.slice(start, end - 1)

  const listeners = []
  const queue = []
  const link = {
    href: 'https://example.test/files/report.txt',
    closest: (selector) => (selector === 'a[download]' ? link : null),
    getAttribute: (name) => (name === 'download' ? 'report.txt' : null),
  }
  const document = {
    addEventListener: (type, handler) => listeners.push([type, handler]),
  }
  const window = { __debDownloadHooked: undefined, __debDownloadQueue: queue }
  const sandbox = {
    window,
    document,
    btoa: (text) => Buffer.from(text, 'binary').toString('base64'),
    fetch: async () => ({
      ok: true,
      blob: async () => ({
        size: 5,
        type: 'text/plain',
        arrayBuffer: async () => new Uint8Array(Buffer.from('hello')).buffer,
      }),
    }),
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(script, sandbox, { filename: 'download-hook.js' })
  return { window, listeners, queue, link }
}

test('the snapshot leaves behind what a click needs to re-find an entry', () => {
  // A re-render replaces the node and the data-deb-index marker dies with it;
  // the recorded loc/tag/label is the only way back to the same element.
  const nodes = [node({ label: 'one' })]
  const sandbox = {
    document: { querySelectorAll: () => nodes, body: { innerText: '' }, title: 'fake' },
    location: { href: 'https://example.test/' },
    getComputedStyle: (element) => element.style,
    CSS: { escape: (value) => String(value) },
    innerWidth: 1280,
    innerHeight: 800,
    console,
  }
  vm.createContext(sandbox)
  const result = vm.runInContext(snapshotScript(10, 200, {}), sandbox, { filename: 'guest-snapshot.js' })
  assert.equal(result.collapsed, false)
  assert.equal(Array.isArray(sandbox.__debRefs), true, 'the refs live on the page for the click to use')
  assert.equal(sandbox.__debRefs[0].tag, 'a')
  assert.equal(sandbox.__debRefs[0].label, 'one')
  assert.equal(typeof sandbox.__debRefs[0].loc, 'string', 'a handle is recorded even without an id')
})

test('a 0x0 panel is reported by the snapshot itself', () => {
  const nodes = [node({ label: 'one' })]
  const sandbox = {
    document: { querySelectorAll: () => nodes, body: { innerText: '' }, title: 'fake' },
    location: { href: 'https://example.test/' },
    getComputedStyle: (element) => element.style,
    CSS: { escape: (value) => String(value) },
    innerWidth: 0,
    innerHeight: 0,
    console,
  }
  vm.createContext(sandbox)
  const result = vm.runInContext(snapshotScript(10, 200, {}), sandbox, { filename: 'guest-snapshot.js' })
  assert.equal(result.collapsed, true)
  assert.equal(result.elements.length, 1, 'the DOM still answers, which is why the flag has to travel')
})

test('the download hook turns a click into bytes the panel can save', async () => {
  const { window, listeners, link } = runDownloadHook()
  assert.equal(window.__debDownloadHooked, true, 'the hook installs itself once')
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0][0], 'click')

  let prevented = 0
  let stopped = 0
  listeners[0][1]({
    target: link,
    preventDefault: () => { prevented += 1 },
    stopPropagation: () => { stopped += 1 },
  })

  // The host cancels the real download, so the click must be swallowed here.
  assert.equal(prevented, 1, 'the browser must not try to download it itself')
  assert.equal(stopped, 1)

  // The fetch is asynchronous; one macrotask is enough for this stub.
  await new Promise((resolve) => setTimeout(resolve, 10))
  // The script owns the queue (it assigns a fresh array), so read it off the window.
  const saved = window.__debDownloadQueue
  assert.equal(saved.length, 1)
  assert.equal(saved[0].state, 'ready')
  assert.equal(saved[0].name, 'report.txt')
  assert.equal(Buffer.from(saved[0].base64, 'base64').toString('utf8'), 'hello')
})

test('a click that is not on a download link is left alone', async () => {
  const { listeners } = runDownloadHook()
  let prevented = 0
  listeners[0][1]({
    target: { closest: () => null },
    preventDefault: () => { prevented += 1 },
    stopPropagation: () => {},
  })
  assert.equal(prevented, 0, 'ordinary clicks must reach the page untouched')
})

test('scroll top and bottom are absolute, not a signed page step', () => {
  const scrollCase = source.slice(source.indexOf("case 'scroll':"), source.indexOf("case 'read':"))
  assert.match(scrollCase, /direction === 'top' \|\| direction === 'bottom'/)
  assert.match(scrollCase, /window\.scrollTo\(window\.scrollX/)
})

test('a draggable source falls back to synthesized drag events', () => {
  // A webview cannot start an OS drag: mousedown plus moves produced no drop at all
  // on the fixture page. Both routes must stay, and the `draggable` one must be the
  // one that answers pages built on HTML5 drag-and-drop.
  const dragCase = source.slice(source.indexOf("case 'drag':"), source.indexOf("case 'upload':"))
  assert.match(dragCase, /a\.draggable === true \|\| a\.getAttribute\('draggable'\) === 'true'/)
  assert.match(dragCase, /new DragEvent\(type/)
  assert.match(dragCase, /fire\(a, 'dragstart'\)/)
  assert.match(dragCase, /fire\(b, 'drop'\)/)
  assert.match(dragCase, /mode: 'drag-events'/)
  assert.match(dragCase, /mode: 'pointer'/)
})

test('upload rebuilds File objects in the page instead of touching a path', () => {
  const uploadCase = source.slice(source.indexOf("case 'upload':"), source.indexOf("case 'http':"))
  assert.match(uploadCase, /new DataTransfer\(\)/)
  assert.match(uploadCase, /new File\(\[bytes\]/)
  assert.match(uploadCase, /node\.files = transfer\.files/)
  assert.doesNotMatch(uploadCase, /file:\/\//, 'a page must never be handed a local path')
})

test('the guest click retries a vanished index through the recorded loc', () => {
  // A framework re-render replaces the node and its data-deb-index marker; the
  // retry is what keeps "click #14" working across one. Tag and label must agree.
  const pickBlock = source.slice(source.indexOf('const pick = (args) =>'), source.indexOf('const pointOf = async'))
  assert.match(pickBlock, /__debRefs/)
  assert.match(pickBlock, /data-deb-index/)
  assert.match(pickBlock, /tagName\.toLowerCase\(\) !== ref\.tag/)
  assert.match(pickBlock, /indexOf\(ref\.label\.slice\(0, 24\)\)/)
})

test('the snapshot records loc, tag and label for a later click', () => {
  assert.match(snapshotScript(0, 200, {}), /__debRefs/)
})

test('a download link is served by the page, because the host cancels the real one', () => {
  // `will-download` is preventDefault()ed on this partition, so a download link is
  // silently inert. The hook has to stay, and it has to fetch in the page — that is
  // the only side holding the site's cookies.
  assert.match(source, /__debDownloadHooked/)
  assert.match(source, /closest\('a\[download\]'\)/)
  assert.match(source, /window\.__debDownloadQueue\.push/)
  assert.match(source, /credentials: 'include'/)
  const downloadCase = source.slice(source.indexOf("case 'download':"), source.indexOf("case 'http':"))
  assert.match(downloadCase, /base64: btoa\(binary\)/, 'the bytes travel back over the guest channel')
})
