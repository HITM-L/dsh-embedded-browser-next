/**
 * Measures the frame ceiling of `Page.startScreencast` in this environment.
 *
 * The panel is only as smooth as the frames Chrome emits, so before blaming the
 * transport (WebSocket, JPEG decode, canvas paint) this has to be pinned down:
 * a 60 fps animation is driven in the page, then the CDP stream is timed on its
 * own. Whatever this reports is the hard ceiling every panel inherits.
 *
 *   node test/integration/screencast-rate.mjs
 */

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager, sleep } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const WINDOW_MS = 4000

/**
 * Time one screencast configuration against a page that repaints every frame.
 *
 * @param page - the session's CDP page.
 * @param options - `quality`, `maxWidth`, `maxHeight`.
 * @returns Frame count, elapsed time, bytes and the derived rates.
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
  // Base64 inflates by 4/3; the panel receives the decoded bytes.
  const decoded = (bytes * 3) / 4
  return {
    frames,
    elapsed,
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
    profileDir: join(tmpdir(), 'dsh-eb-rate-test'),
  },
  logger: silent,
})

const sid = 'rate-probe'
try {
  await manager.navigate(sid, 'about:blank')
  // A page that changes every animation frame: without motion Chrome's
  // screencast emits nothing at all, and the probe would measure zero.
  const armed = await manager.evaluate(
    sid,
    `(() => {
       const box = document.createElement('div');
       box.style.cssText = 'position:fixed;left:0;top:0;width:240px;height:240px;background:#e11;border-radius:50%';
       document.body.append(box);
       let t = 0;
       const tick = () => {
         t = (t + 4) % 900;
         box.style.transform = 'translateX(' + t + 'px) rotate(' + (t * 0.5) + 'deg)';
         requestAnimationFrame(tick);
       };
       requestAnimationFrame(tick);
       return 'armed';
     })()`,
  )
  assert.equal(armed, 'armed')

  const page = manager.session(sid).page
  const dpr = await manager.evaluate(sid, 'window.devicePixelRatio')
  console.log(`devicePixelRatio ${dpr} (renderScale 1.5)\n`)

  const cases = [
    { label: 'current: 2160x1350 q85', options: { quality: 85, maxWidth: 2160, maxHeight: 1350 } },
    { label: 'capped 1x: 1440x900 q85', options: { quality: 85, maxWidth: 1440, maxHeight: 900 } },
    { label: 'old default: 1440x900 q60', options: { quality: 60, maxWidth: 1440, maxHeight: 900 } },
    { label: 'small: 1126x1494 q85', options: { quality: 85, maxWidth: 1126, maxHeight: 1494 } },
  ]

  for (const entry of cases) {
    const result = await measure(page, entry.options)
    console.log(
      `${entry.label.padEnd(28)} ${String(result.fps).padStart(5)} fps   ` +
        `${String(result.megabytesPerSecond).padStart(6)} MB/s   ${String(result.kilobytesPerFrame).padStart(4)} KB/frame   (${result.frames} frames)`,
    )
  }
} finally {
  await manager.stop().catch(() => {})
}
