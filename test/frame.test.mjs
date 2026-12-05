import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// The hub keeps a stream log for the maintainer; a test run must not append to it.
process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { createBrowserRouter } = await import('../lib/router.js')

/** A router whose page is the given parent URL with the given frames. */
function make({ frames = [], url = 'https://parent.test/page' } = {}) {
  const calls = []
  const manager = {
    navSeq: 1,
    pageInfo: async () => ({ url }),
    snapshot: async () => ({ url, elements: [], text: '', frames }),
    navigate: async (sessionId, target) => {
      calls.push(['navigate', sessionId, target])
      return { url: target, title: '' }
    },
  }
  const router = createBrowserRouter({ manager, hub: { guestAvailable: () => false } })
  return { router, calls }
}

test('op=open by index navigates to the frame src and remembers the parent', async () => {
  const { router, calls } = make({ frames: [{ src: 'https://pay.test/checkout', origin: 'https://pay.test' }] })
  const result = await router.frameOpen('s', { index: 0 })
  assert.equal(result.url, 'https://pay.test/checkout')
  assert.equal(result.returnTo, 'https://parent.test/page')
  assert.equal(result.frame, 0)
  // The state loss is the whole cost of this operation, so it has to be said.
  assert.match(result.warning, /LOST/)
  assert.match(result.warning, /does not restore/)
  assert.deepEqual(calls, [['navigate', 's', 'https://pay.test/checkout']])
})

test('op=back returns to the page that was open when op=open ran', async () => {
  const { router, calls } = make({ frames: [{ src: 'https://pay.test/checkout' }] })
  await router.frameOpen('s', { index: 0 })
  const back = await router.frameBack('s')
  assert.equal(back.url, 'https://parent.test/page')
  assert.match(back.note, /not restored/)
  assert.deepEqual(calls.at(-1), ['navigate', 's', 'https://parent.test/page'])
})

test('a second op=back has nothing left to undo', async () => {
  const { router } = make({ frames: [{ src: 'https://pay.test/checkout' }] })
  await router.frameOpen('s', { index: 0 })
  await router.frameBack('s')
  await assert.rejects(() => router.frameBack('s'), /nothing to go back to/)
})

test('op=back without any prior open is a readable error', async () => {
  const { router } = make()
  await assert.rejects(() => router.frameBack('s'), /nothing to go back to/)
})

test('op=open with an explicit url skips the frame list', async () => {
  const { router, calls } = make()
  const result = await router.frameOpen('s', { url: 'https://pay.test/x' })
  assert.equal(result.url, 'https://pay.test/x')
  assert.equal(calls.length, 1)
})

test('op=open needs an index or a url', async () => {
  const { router } = make()
  await assert.rejects(() => router.frameOpen('s', {}), /needs index/)
})

test('an index past the list names the count instead of guessing', async () => {
  const { router } = make({ frames: [{ src: 'https://a.test' }] })
  await assert.rejects(() => router.frameOpen('s', { index: 3 }), /there are 1/)
})

test('a frame without a src is refused rather than navigated to nothing', async () => {
  const { router } = make({ frames: [{}] })
  await assert.rejects(() => router.frameOpen('s', { index: 0 }), /no src/)
})

test('a failed open still leaves a way back', async () => {
  const calls = []
  const manager = {
    navSeq: 1,
    pageInfo: async () => ({ url: 'https://parent.test/page' }),
    snapshot: async () => ({ url: 'https://parent.test/page', elements: [], text: '', frames: [{ src: 'https://dead.test/x' }] }),
    navigate: async (sessionId, target) => {
      calls.push(['navigate', sessionId, target])
      if (target === 'https://dead.test/x') throw new Error('navigation failed: net::ERR_CONNECTION_REFUSED')
      return { url: target }
    },
  }
  const router = createBrowserRouter({ manager, hub: { guestAvailable: () => false } })
  await assert.rejects(
    () => router.frameOpen('s', { index: 0 }),
    /op=back to return to https:\/\/parent\.test\/page/,
    'a failed navigation must name the way back, because the tab is already on the error page',
  )
  const back = await router.frameBack('s')
  assert.equal(back.url, 'https://parent.test/page')
})

test('the frame tool is registered and documents the state loss', async () => {
  const source = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
  assert.match(source, /name: 'browser_embedded_frame'/)
  assert.match(source, /\n    frame,\n/)
  assert.match(source, /DESTRUCTIVE for the parent page/)
  assert.match(source, /op=back only reloads the original URL/)
})
