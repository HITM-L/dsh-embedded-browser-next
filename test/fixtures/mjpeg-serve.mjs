/**
 * End-to-end probe for the MJPEG transport, usable without restarting the host.
 *
 * Serves three colour frames through the real `MjpegSink` and a page that reports
 * what the `<img>` element actually received, including a sampled pixel, so
 * "the picture is streaming" and "the picture is frozen on frame 1" cannot be
 * confused.
 *
 *   node test/fixtures/mjpeg-serve.mjs
 *   # then open http://127.0.0.1:8900/ in any browser
 */

import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MjpegSink } from '../../lib/mjpeg.js'

const here = dirname(fileURLToPath(import.meta.url))
const frames = ['frame1', 'frame2', 'frame3'].map((name) =>
  readFileSync(join(here, 'mjpeg-frames', `${name}.jpg`)),
)
const port = Number(process.env.MJPEG_PORT ?? 8900)
const frameMs = Number(process.env.MJPEG_FRAME_MS ?? 150)

const page = `<!doctype html>
<meta charset="utf-8">
<title>mjpeg probe</title>
<style>
  body { margin: 0; font: 14px system-ui; background: #111; color: #eee }
  img { display: block; width: 100%; max-width: 640px; margin: 0 auto; background: #222 }
  pre { padding: 8px 12px; white-space: pre-wrap }
</style>
<img id="live" src="/stream">
<pre id="log">starting…</pre>
<script>
  const img = document.getElementById('live')
  const log = document.getElementById('log')
  let loads = 0
  let errors = 0
  const started = Date.now()
  img.addEventListener('load', () => { loads += 1 })
  img.addEventListener('error', () => { errors += 1 })
  // Sampling a corner pixel is the only way to prove the element is repainting:
  // a replacement stream fires \`load\` once and then updates silently.
  setInterval(async () => {
    let rgb = 'n/a'
    try {
      const bitmap = await createImageBitmap(img)
      const canvas = new OffscreenCanvas(1, 1)
      const context = canvas.getContext('2d')
      context.drawImage(bitmap, 0, 0, 1, 1)
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data
      rgb = [r, g, b].join(',')
      bitmap.close()
    } catch (error) {
      rgb = 'sample-failed: ' + error.message
    }
    log.textContent =
      'size=' + img.naturalWidth + 'x' + img.naturalHeight +
      '  corner_rgb=' + rgb +
      '  loads=' + loads + '  errors=' + errors +
      '  elapsed=' + Math.round((Date.now() - started) / 1000) + 's'
  }, 400)
</script>`

const server = http.createServer((req, res) => {
  const url = req.url ?? '/'
  if (url.startsWith('/stream')) {
    const sink = new MjpegSink({ response: res, logger: { debug() {} } })
    let index = 0
    const timer = setInterval(() => {
      if (sink.closed) {
        clearInterval(timer)
        return
      }
      sink.sendBinary(frames[index++ % frames.length])
    }, frameMs)
    res.on('close', () => {
      clearInterval(timer)
      sink.close()
    })
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(page)
})

server.listen(port, '127.0.0.1', () => {
  console.log(`mjpeg probe on http://127.0.0.1:${port}/ (${frames.length} frames, ${frameMs}ms each)`)
})
