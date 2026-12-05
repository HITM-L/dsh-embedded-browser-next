/**
 * One HTTP response that a panel renders with a plain `<img>`.
 *
 * The point is not the encoding. It is that **no JavaScript touches the pixels**.
 * A `multipart/x-mixed-replace` response lets the browser's own image pipeline
 * decode each part and composite it, so the panel's main thread stays free for
 * input handling. The canvas path this replaces decoded and redrew every frame on
 * that same thread, which is where the latency and the stutter came from.
 *
 * The sink deliberately implements the same tiny surface `ScreencastHub` already
 * uses for WebSocket panels (`sendJson` / `sendBinary` / `bufferedAmount` /
 * `on('close')`), so the hub does not need a second code path: an HTTP viewer and
 * a WebSocket viewer are both just "a place frames go".
 *
 * It is receive-only. Input still travels over the session's WebSocket, because a
 * replacement response has no upstream.
 *
 * @module dsh-embedded-browser/mjpeg
 */

import { EventEmitter } from 'node:events'

/** Boundary token; unique per response so a stale reader cannot splice frames. */
let boundarySeq = 0

/**
 * Stream JPEG frames to one `<img>` element.
 */
export class MjpegSink extends EventEmitter {
  /**
   * @param options - the response to hold open, plus a debug logger.
   */
  constructor({ response, logger }) {
    super()
    this.response = response
    this.logger = logger
    this.boundary = `dsh-eb-${Date.now().toString(36)}-${(boundarySeq += 1)}`
    /** Filled in by the hub, like a WebSocket connection's. */
    this.sessionId = undefined
    this.watching = false
    this.focusedAt = 0
    this.closed = false
    this.frames = 0
    this.bytes = 0
    // A viewer closing its tab or navigating away is the normal way this ends, and
    // Node reports it **asynchronously**: `response.write()` at that moment
    // succeeds, and the broken pipe surfaces later as a `close`/`error` event on
    // the response. `try/catch` around the write therefore cannot see it. Worse,
    // an unhandled `error` on a ServerResponse is an uncaught exception — one
    // panel being closed while frames were in flight could take the whole host
    // down. The sink owns its own response, so it owns these two listeners.
    this.onResponseClose = () => this.close()
    this.onResponseError = (error) => {
      this.logger?.debug?.(`mjpeg response error: ${error?.message ?? error}`)
      this.close()
    }
    // Optional call: a real ServerResponse is always an emitter, but the sink is
    // also exercised against minimal stand-ins in unit tests.
    response.on?.('close', this.onResponseClose)
    response.on?.('error', this.onResponseError)
    this.open()
  }

  /** Bytes queued but not yet flushed — the hub drops frames above this. */
  get bufferedAmount() {
    return this.response.writableLength ?? 0
  }

  /** Start the multipart response so `<img>` shows a spinner, not an error. */
  open() {
    try {
      this.response.writeHead(200, {
        'Content-Type': `multipart/x-mixed-replace; boundary=${this.boundary}`,
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        Pragma: 'no-cache',
        Connection: 'keep-alive',
        // A proxy that buffers would turn the stream into one giant image.
        'X-Accel-Buffering': 'no',
      })
      this.response.flushHeaders?.()
    } catch (error) {
      this.logger?.debug?.(`mjpeg open failed: ${error.message}`)
      this.closed = true
    }
  }

  /**
   * Control messages have no representation on a replacement stream.
   *
   * The panel still receives them over its WebSocket; this sink only carries
   * pictures.
   */
  sendJson() {
    return false
  }

  /**
   * Write one JPEG as a multipart part.
   *
   * @param buffer - the encoded frame.
   * @returns whether it was accepted.
   */
  sendBinary(buffer) {
    if (this.closed) return false
    // Corked so the five pieces leave as a single write. They are one image: a
    // flush between `Content-Length` and the body would hand the panel's decoder
    // a half-written part, and it would also cost four extra syscalls per frame —
    // at 60 fps and 350 KB a frame, that is real time on the path that decides
    // how quickly the picture follows the hand.
    try {
      this.response.cork?.()
    } catch {
      /* a stand-in response in tests may not implement cork */
    }
    try {
      this.response.write(`--${this.boundary}\r\n`)
      this.response.write('Content-Type: image/jpeg\r\n')
      this.response.write(`Content-Length: ${buffer.length}\r\n\r\n`)
      this.response.write(buffer)
      this.response.write('\r\n')
      this.frames += 1
      this.bytes += buffer.length
      return true
    } catch (error) {
      this.logger?.debug?.(`mjpeg write failed: ${error.message}`)
      this.close()
      return false
    } finally {
      try {
        this.response.uncork?.()
      } catch {
        /* ditto */
      }
    }
  }

  /** End the response and tell the hub to recompute who owns the stream. */
  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.response.off?.('close', this.onResponseClose)
      this.response.off?.('error', this.onResponseError)
    } catch {
      /* an already-detached emitter is fine */
    }
    try {
      this.response.end()
    } catch {
      /* the peer may already be gone */
    }
    this.emit('close')
  }
}
