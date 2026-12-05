/**
 * The multipart framing is the whole contract between the host and a plain
 * `<img>`, and a single wrong byte turns the picture into a broken icon with no
 * error anywhere. These tests pin the exact bytes.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MjpegSink } from '../lib/mjpeg.js'

/** Minimal stand-in for a Node `http.ServerResponse`. */
function fakeResponse() {
  const chunks = []
  return {
    chunks,
    writableLength: 0,
    status: undefined,
    headers: undefined,
    flushed: false,
    ended: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      return this
    },
    flushHeaders() {
      this.flushed = true
    },
    write(chunk) {
      const buffer = Buffer.from(chunk)
      chunks.push(buffer)
      this.writableLength += buffer.length
      return true
    },
    end() {
      this.ended = true
      return this
    },
    text() {
      return Buffer.concat(chunks).toString('binary')
    },
  }
}

const silent = { debug() {}, info() {}, warn() {}, error() {} }

test('the response starts as a replacement stream with its own boundary', () => {
  const response = fakeResponse()
  const sink = new MjpegSink({ response, logger: silent })
  assert.equal(response.status, 200)
  assert.match(String(response.headers['Content-Type']), /^multipart\/x-mixed-replace; boundary=dsh-eb-/)
  assert.equal(response.headers['Cache-Control'].includes('no-store'), true)
  // A buffering proxy would collapse the stream into one enormous image.
  assert.equal(response.headers['X-Accel-Buffering'], 'no')
  assert.equal(response.flushed, true)
  assert.equal(response.headers['Content-Type'].includes(sink.boundary), true)
})

test('each frame is one well-formed multipart part', () => {
  const response = fakeResponse()
  const sink = new MjpegSink({ response, logger: silent })
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  assert.equal(sink.sendBinary(frame), true)
  const text = response.text()
  assert.equal(text, `--${sink.boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\nÿØÿÙ\r\n`)
  assert.equal(sink.frames, 1)
  assert.equal(sink.bytes, 4)
})

test('several frames keep their own part each', () => {
  const response = fakeResponse()
  const sink = new MjpegSink({ response, logger: silent })
  sink.sendBinary(Buffer.from([1]))
  sink.sendBinary(Buffer.from([2]))
  const text = response.text()
  assert.equal(text.split(`--${sink.boundary}`).length - 1, 2)
  assert.equal(sink.frames, 2)
})

test('control messages are never written to a replacement stream', () => {
  const response = fakeResponse()
  const sink = new MjpegSink({ response, logger: silent })
  const before = response.chunks.length
  assert.equal(sink.sendJson({ type: 'hello' }), false)
  assert.equal(response.chunks.length, before)
})

test('a closed sink refuses frames instead of throwing', () => {
  const response = fakeResponse()
  const sink = new MjpegSink({ response, logger: silent })
  let closed = 0
  sink.on('close', () => {
    closed += 1
  })
  sink.close()
  sink.close()
  assert.equal(closed, 1, 'close is idempotent')
  assert.equal(response.ended, true)
  assert.equal(sink.sendBinary(Buffer.from([9])), false)
})

test('a failing write closes the sink so the hub can recompute the stream', () => {
  const response = fakeResponse()
  response.write = () => {
    throw new Error('EPIPE')
  }
  const sink = new MjpegSink({ response, logger: silent })
  let closed = 0
  sink.on('close', () => {
    closed += 1
  })
  assert.equal(sink.sendBinary(Buffer.from([1])), false)
  assert.equal(closed, 1)
  assert.equal(sink.closed, true)
})

test('bufferedAmount reports the response backlog', () => {
  const response = fakeResponse()
  const sink = new MjpegSink({ response, logger: silent })
  assert.equal(sink.bufferedAmount, 0)
  sink.sendBinary(Buffer.from([1, 2, 3]))
  assert.equal(sink.bufferedAmount, response.writableLength)
})
