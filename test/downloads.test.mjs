/**
 * Guards for writing downloaded bytes to disk.
 *
 * The file name comes from the site (a `Content-Disposition` header, a `download`
 * attribute, or a URL path) — that is attacker-controlled text deciding a path on this
 * machine. It may never contain a separator, a drive letter, or `..`.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DSH_BROWSER_STREAM_LOG = 'off'

const { safeFileName, nameFromUrl, saveDownload } = await import('../lib/downloads.js')

test('a name from the site can never choose where the file lands', () => {
  assert.equal(safeFileName('../../etc/passwd'), '.._.._etc_passwd')
  assert.equal(safeFileName('C:\\Windows\\evil.exe'), 'C_Windows_evil.exe', 'runs of separators collapse')
  assert.equal(safeFileName('a:b*c?d"e<f>g|h'), 'a_b_c_d_e_f_g_h')
  assert.match(safeFileName(''), /^download-\d+$/, 'nothing usable becomes a timestamped name')
  assert.equal(safeFileName('', 'fallback-name'), 'fallback-name', 'unless the caller named it')
})

test('a name from a URL drops the query string', () => {
  assert.equal(nameFromUrl('https://example.test/a/b/report.pdf?token=abc'), 'report.pdf')
  assert.equal(nameFromUrl('https://example.test/dir/'), 'dir', 'a trailing slash still names something')
  assert.equal(nameFromUrl('https://example.test/', 'fallback.bin'), 'fallback.bin', 'no path at all uses the fallback')
  assert.equal(nameFromUrl('not a url', 'fallback.bin'), 'fallback.bin')
})

test('the bytes are written and reported back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'deb-dl-'))
  try {
    const saved = await saveDownload({
      name: 'note.txt',
      base64: Buffer.from('hello 世界').toString('base64'),
      dir: directory,
    })
    assert.equal(saved.name, 'note.txt')
    assert.equal(saved.bytes, Buffer.byteLength('hello 世界'))
    assert.equal(saved.path, join(directory, 'note.txt'))
    assert.equal(await readFile(saved.path, 'utf8'), 'hello 世界')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('an unnamed download still gets a file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'deb-dl-'))
  try {
    const saved = await saveDownload({
      name: '',
      base64: Buffer.from('x').toString('base64'),
      dir: directory,
      url: 'https://example.test/files/data.json',
    })
    assert.equal(saved.name, 'data.json', 'the URL path names it when the site does not')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
