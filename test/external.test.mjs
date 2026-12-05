/**
 * Handing a URL to the human's own browser.
 *
 * Two things are easy to get wrong and invisible until it matters: a scheme that
 * reaches the shell (this is the plugin's only path from a page to an OS
 * command), and a `spawn` that throws taking the HTTP route down with it.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeExternalUrl, openerFor, systemOpen } from '../lib/external.js'

test('accepts http and https and canonicalizes them', () => {
  assert.equal(normalizeExternalUrl('https://example.test/a b'), 'https://example.test/a%20b')
  assert.equal(normalizeExternalUrl('  http://example.test/  '), 'http://example.test/')
})

test('refuses anything that is not an absolute http(s) URL', () => {
  for (const value of ['', '   ', 'example.test', 'file:///C:/Windows/System32/cmd.exe', 'javascript:alert(1)', 'data:text/html,x', null, 42]) {
    assert.throws(() => normalizeExternalUrl(value), /url|absolute|cannot open/i, `should refuse ${String(value)}`)
  }
})

test('a refused URL is the caller’s mistake, not a host fault', () => {
  try {
    normalizeExternalUrl('file:///etc/passwd')
    assert.fail('should have thrown')
  } catch (error) {
    assert.equal(error.status, 400)
  }
})

test('opens through the platform’s own opener', () => {
  // Never `cmd.exe`: it re-parses its command line, so an `&` in the URL becomes a
  // command separator (measured 2026-11-30 — `?a=1&ver` ran `ver`).
  assert.deepEqual(openerFor('win32', 'https://e.test/'), ['rundll32.exe', ['url.dll,FileProtocolHandler', 'https://e.test/']])
  assert.deepEqual(openerFor('darwin', 'https://e.test/'), ['open', ['https://e.test/']])
  assert.deepEqual(openerFor('linux', 'https://e.test/'), ['xdg-open', ['https://e.test/']])
})

test('a URL full of shell metacharacters stays one argument', () => {
  const url = 'https://e.test/?a=1&b=2&cmd=calc'
  const [command, args] = openerFor('win32', url)
  assert.equal(command, 'rundll32.exe')
  assert.deepEqual(args, ['url.dll,FileProtocolHandler', url])
  assert.equal(args.length, 2, 'nothing splits the URL into a second argument')
})

test('systemOpen spawns the opener detached and returns the URL', () => {
  const calls = []
  const child = { on: () => {}, unref: () => calls.push(['unref']) }
  const url = systemOpen('https://example.test/page', {
    platform: 'win32',
    spawnImpl: (command, args, options) => {
      calls.push([command, args, options])
      return child
    },
  })
  assert.equal(url, 'https://example.test/page')
  const [command, args, options] = calls[0]
  assert.equal(command, 'rundll32.exe')
  assert.deepEqual(args, ['url.dll,FileProtocolHandler', 'https://example.test/page'])
  assert.equal(options.detached, true)
  assert.equal(options.stdio, 'ignore')
  assert.deepEqual(calls[1], ['unref'])
})

test('a spawn that throws becomes a 500, not a crash', () => {
  try {
    systemOpen('https://example.test/', {
      platform: 'linux',
      spawnImpl: () => {
        throw new Error('ENOENT')
      },
    })
    assert.fail('should have thrown')
  } catch (error) {
    assert.equal(error.status, 500)
    assert.match(error.message, /ENOENT/)
  }
})
