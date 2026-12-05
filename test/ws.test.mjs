/**
 * The live channel's frame layer.
 *
 * The panel only ever sees JSON control messages and JPEG frames, so a framing
 * mistake shows up as a frozen canvas with no error anywhere. These pin the
 * length encodings and the masked-client path the browser actually uses.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { encodeFrame, WebSocketConnection } from '../lib/ws.js'

const TEXT = 0x1
const BINARY = 0x2

/** Build a masked client->server frame, the only kind a browser sends. */
function clientFrame(opcode, payload, { fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')
  const mask = Buffer.from([1, 2, 3, 4])
  const length = body.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | length
  } else if (length < 65_536) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = (fin ? 0x80 : 0) | opcode
  const masked = Buffer.from(body)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

/** A socket double that records writes and can be fed bytes. */
function fakeSocket() {
  const socket = new EventEmitter()
  socket.writes = []
  socket.writableLength = 0
  socket.write = (chunk) => {
    socket.writes.push(chunk)
    return true
  }
  socket.end = () => {}
  socket.destroy = () => {}
  return socket
}

/** Collect the messages one connection emits. */
function connect() {
  const socket = fakeSocket()
  const connection = new WebSocketConnection(socket)
  const messages = []
  connection.on('message', (message) => messages.push(message))
  return { socket, connection, messages }
}

test('a short text frame uses the 7-bit length and leaves the mask bit clear', () => {
  const frame = encodeFrame(TEXT, 'hi')
  assert.equal(frame[0], 0x81, 'FIN plus text opcode')
  assert.equal(frame[1], 2, 'length lives in the second byte')
  assert.equal(frame[1] & 0x80, 0, 'server frames are never masked')
  assert.equal(frame.subarray(2).toString(), 'hi')
})

test('a 126-byte payload switches to the 16-bit length', () => {
  const frame = encodeFrame(TEXT, 'x'.repeat(126))
  assert.equal(frame[1], 126)
  assert.equal(frame.readUInt16BE(2), 126)
  assert.equal(frame.length, 4 + 126)
})

test('a 70k payload switches to the 64-bit length', () => {
  const frame = encodeFrame(BINARY, Buffer.alloc(70_000))
  assert.equal(frame[1], 127)
  assert.equal(Number(frame.readBigUInt64BE(2)), 70_000)
  assert.equal(frame.length, 10 + 70_000)
})

test('the exact boundary of each encoding is honoured', () => {
  assert.equal(encodeFrame(TEXT, 'a'.repeat(125))[1], 125)
  assert.equal(encodeFrame(TEXT, 'a'.repeat(126))[1], 126)
  assert.equal(encodeFrame(TEXT, 'a'.repeat(65_535))[1], 126)
  assert.equal(encodeFrame(TEXT, 'a'.repeat(65_536))[1], 127)
})

test('a masked client text frame is decoded', () => {
  const { socket, messages } = connect()
  socket.emit('data', clientFrame(TEXT, 'hello'))
  assert.equal(messages.length, 1)
  assert.equal(messages[0].type, 'text')
  assert.equal(messages[0].data, 'hello')
})

test('a binary frame keeps its bytes', () => {
  const { socket, messages } = connect()
  socket.emit('data', clientFrame(BINARY, Buffer.from([0xff, 0xd8, 0xff])))
  assert.equal(messages[0].type, 'binary')
  assert.deepEqual([...messages[0].data], [0xff, 0xd8, 0xff])
})

test('a frame split across two TCP chunks is still one message', () => {
  const { socket, messages } = connect()
  const frame = clientFrame(TEXT, 'split-me')
  socket.emit('data', frame.subarray(0, 3))
  assert.equal(messages.length, 0, 'nothing is emitted from a partial frame')
  socket.emit('data', frame.subarray(3))
  assert.equal(messages.length, 1)
  assert.equal(messages[0].data, 'split-me')
})

test('two frames arriving in one chunk are delivered separately', () => {
  const { socket, messages } = connect()
  socket.emit('data', Buffer.concat([clientFrame(TEXT, 'one'), clientFrame(TEXT, 'two')]))
  assert.deepEqual(messages.map((message) => message.data), ['one', 'two'])
})

test('fragments are joined before the message is emitted', () => {
  const { socket, messages } = connect()
  socket.emit('data', clientFrame(TEXT, 'frag', { fin: false }))
  assert.equal(messages.length, 0)
  socket.emit('data', clientFrame(0x0, 'ment', { fin: true }))
  assert.equal(messages.length, 1)
  assert.equal(messages[0].data, 'fragment')
})

test('a masked frame without its mask key waits for the rest instead of misreading it', () => {
  const { socket, connection, messages } = connect()
  // 0x81 0x85 declares a 5-byte masked payload but ships neither mask key nor body.
  socket.emit('data', Buffer.from([0x81, 0x85]))
  assert.equal(messages.length, 0, 'no message may be produced from a partial frame')
  assert.equal(connection.closed, false, 'an incomplete frame is not a protocol violation')
})

test('an unmasked client frame is rejected (clients must mask)', () => {
  const { socket, connection, messages } = connect()
  socket.emit('data', encodeFrame(TEXT, 'unmasked'))
  assert.equal(messages.length, 0)
  assert.equal(connection.closed, true)
})

test('sendText writes one server frame the browser can read', () => {
  const { socket, connection } = connect()
  connection.sendJson({ ok: true })
  assert.equal(socket.writes.length, 1)
  const frame = socket.writes[0]
  assert.equal(frame[0], 0x81)
  assert.equal(frame[1] & 0x80, 0, 'server to client must stay unmasked')
  assert.deepEqual(JSON.parse(frame.subarray(2).toString()), { ok: true })
})
