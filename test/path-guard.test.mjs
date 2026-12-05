/**
 * The two rules that stand between a page and the filesystem.
 *
 * A page is untrusted input. `browser_embedded_upload` attaches a local file to
 * it, and `browser_embedded_download` decides where bytes land — so both have to
 * refuse the paths an injection would ask for, and both have to keep working for
 * the paths a legitimate call uses.
 */

import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertDownloadDir, assertUploadAllowed, downloadRoot, uploadRefusal } from '../lib/paths.js'

test('an upload from a credentials folder is refused, with the reason', () => {
  const secret = join(homedir(), '.ssh', 'id_rsa')
  assert.match(uploadRefusal(secret), /\.ssh/)
  assert.throws(() => assertUploadAllowed(secret), /refusing to upload/)
})

test('the agent state folder is refused at any depth', () => {
  assert.throws(() => assertUploadAllowed(join(homedir(), '.dsh', 'profiles', 'x.json')), /\.dsh/)
  assert.throws(() => assertUploadAllowed(join('D:', 'work', '.gemini', 'creds.json')), /\.gemini/)
})

test('an operating-system directory is refused', () => {
  const root = process.env.SystemRoot ?? process.env.windir
  if (root === undefined) return
  assert.match(uploadRefusal(join(root, 'win.ini')), /operating-system/)
  assert.throws(() => assertUploadAllowed(join(root, 'System32', 'drivers', 'etc', 'hosts')), /operating-system/)
})

test('an ordinary document is allowed and comes back absolute', () => {
  const file = join(homedir(), 'Documents', 'report.pdf')
  assert.equal(uploadRefusal(file), undefined)
  assert.equal(assertUploadAllowed(file), file)
})

test('an empty path is refused rather than passed to CDP', () => {
  assert.match(uploadRefusal(''), /empty/)
  assert.throws(() => assertUploadAllowed('   '), /refusing to upload/)
})

test('downloads default to the plugin folder when no directory is named', () => {
  assert.equal(assertDownloadDir(undefined), downloadRoot())
  assert.equal(assertDownloadDir(''), downloadRoot())
})

test('a download directory inside the plugin folder is kept', () => {
  const nested = join(downloadRoot(), 'invoices')
  assert.equal(assertDownloadDir(nested), nested)
  assert.equal(assertDownloadDir(downloadRoot()), downloadRoot())
})

test('a download escape is an error, not a silent clamp', () => {
  assert.throws(() => assertDownloadDir(homedir()), /refusing to download to/)
  assert.throws(() => assertDownloadDir(join(homedir(), 'Documents')), /refusing to download to/)
  // A prefix that merely starts with the same letters must not pass as a child.
  assert.throws(() => assertDownloadDir(`${downloadRoot()}-elsewhere`), /refusing to download to/)
})
