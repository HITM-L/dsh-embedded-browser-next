/**
 * Measures the screencast rate on a *real* page rather than a blank one.
 *
 * `screencast-rate.mjs` proves the transport can carry 58 fps, and
 * `Page.startScreencast` is change-driven — so the rate a panel sees is really
 * "how often can Chrome composite this page". A plain-colour probe page is
 * cheap to composite; a wiki article is not. This distinguishes "the plugin is
 * slow" from "the page is expensive", which is the only way to answer whether a
 * low number is fixable here at all.
 *
 *   node test/integration/screencast-rate-real.mjs [url]
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager, sleep } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const url = process.argv[2] ?? 'https://zh.wikipedia.org/wiki/DeepSeek'
const WINDOW_MS = 5000

/**
 * Time `Page.startScreencast` while the page keeps changing.
 *
 * @param page - the session's CDP page.
 * @param options - `quality`, `maxWidth`, `maxHeight`.
 * @returns Measured frames and rates.
 */
async function measure(page, { quality, maxWidth, maxHeight }) {
  let frames = 0
  let bytes = 0
  const detach = page.on('Page.screencastFrame', (params) => {
    frames += 1
    bytes += String(params.data ?? '').length
    void page.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  })
  const startedAt = Date.now()
  await page.send('Page.startScreencast', { format: 'jpeg', quality, maxWidth, maxHeight, everyNthFrame: 1 })
  await sleep(WINDOW_MS)
  await page.send('Page.stopScreencast').catch(() => {})
  const elapsed = Date.now() - startedAt
  detach()
  const decoded = (bytes * 3) / 4
  return {
    frames,
    fps: Number(((frames * 1000) / elapsed).toFixed(1)),
    megabytesPerSecond: Number(((decoded * 1000) / elapsed / 1024 / 1024).toFixed(2)),
    kilobytesPerFrame: frames === 0 ? 0 : Math.round(decoded / frames / 1024),
  }
}

const manager = new BrowserManager({
  config: {
    mode: 'headless',
    idleShutdownMinutes: 0,
    viewport: '1440x900',
    renderScale: 1.5,
    profileDir: join(tmpdir(), 'dsh-eb-rate-real-test'),
  },
  logger: silent,
})

const sid = 'rate-real'
const limit = { quality: 85, maxWidth: 2160, maxHeight: 1350 }
try {
  await manager.navigate(sid, url)
  const page = manager.session(sid).page
  const title = await manager.evaluate(sid, 'document.title')
  console.log(`page: ${title}`)
  console.log(`url:  ${url}\n`)

  // 1. Continuous scroll: the closest thing to what a person does in a panel.
  await manager.evaluate(
    sid,
    `(() => {
       window.__probeScroll = () => {
         window.scrollBy(0, 3);
         if (window.scrollY + innerHeight >= document.body.scrollHeight - 10) window.scrollTo(0, 0);
         requestAnimationFrame(window.__probeScroll);
       };
       requestAnimationFrame(window.__probeScroll);
       return 'scrolling';
     })()`,
  )
  const scrolling = await measure(page, limit)
  console.log(`scrolling  ${String(scrolling.fps).padStart(5)} fps  ${String(scrolling.kilobytesPerFrame).padStart(4)} KB/frame  ${scrolling.megabytesPerSecond} MB/s`)

  // 2. Stop scrolling, then drive a cheap animation: isolates page cost from
  //    scroll-induced layer work.
  await manager.evaluate(
    sid,
    `(() => {
       window.__probeScroll = undefined;
       const box = document.createElement('div');
       box.style.cssText = 'position:fixed;right:8px;top:8px;width:120px;height:120px;background:#e11;z-index:2147483647';
       document.body.append(box);
       let t = 0;
       const tick = () => { t = (t + 3) % 400; box.style.transform = 'translateX(' + t + 'px)'; requestAnimationFrame(tick); };
       requestAnimationFrame(tick);
       return 'animated';
     })()`,
  )
  const animated = await measure(page, limit)
  console.log(`animated   ${String(animated.fps).padStart(5)} fps  ${String(animated.kilobytesPerFrame).padStart(4)} KB/frame  ${animated.megabytesPerSecond} MB/s`)

  // 3. The same animation with the frame ceiling pulled back to 1x.
  const reduced = await measure(page, { quality: 85, maxWidth: 1440, maxHeight: 900 })
  console.log(`animated1x ${String(reduced.fps).padStart(5)} fps  ${String(reduced.kilobytesPerFrame).padStart(4)} KB/frame  ${reduced.megabytesPerSecond} MB/s`)

  // 4. What the page itself composites at, independent of the screencast.
  const compositor = await manager.evaluate(
    sid,
    `new Promise((resolve) => {
       let frames = 0;
       const started = performance.now();
       const tick = () => {
         frames += 1;
         if (performance.now() - started < 3000) return requestAnimationFrame(tick);
         resolve(JSON.stringify({ fps: +(frames * 1000 / (performance.now() - started)).toFixed(1) }));
       };
       requestAnimationFrame(tick);
     })`,
  )
  console.log(`page rAF   ${JSON.parse(compositor).fps} fps  (how often the page itself paints)`)
} finally {
  await manager.stop().catch(() => {})
}
