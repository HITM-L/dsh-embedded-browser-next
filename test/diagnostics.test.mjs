/**
 * The diagnostic log locations.
 *
 * These used to be absolute paths under the maintainer's own work directory,
 * which made every trace silently vanish on any other machine. The tests pin the
 * resolution order so that regression cannot come back quietly.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import { homeDir, logFile } from '../lib/diagnostics.js'

/** Run `fn` with `vars` applied, restoring the previous values afterwards. */
function withEnv(vars, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('DSH_HOME wins over the documented default', () => {
  withEnv({ DSH_HOME: path.join('X:', 'harness') }, () => {
    assert.equal(homeDir(), path.join('X:', 'harness'))
  })
})

test('without DSH_HOME the home is ~/.dsh', () => {
  withEnv({ DSH_HOME: undefined }, () => {
    assert.equal(homeDir(), path.join(os.homedir(), '.dsh'))
  })
})

test('an empty DSH_HOME is ignored rather than used as the cwd', () => {
  withEnv({ DSH_HOME: '' }, () => {
    assert.equal(homeDir(), path.join(os.homedir(), '.dsh'))
  })
})

test('a log file defaults to <home>/logs/<name>', () => {
  withEnv({ DSH_HOME: path.join('X:', 'harness'), DSH_BROWSER_BOOT_LOG: undefined }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), path.join('X:', 'harness', 'logs', 'browser-boot.log'))
  })
})

test('the environment variable relocates the file', () => {
  withEnv({ DSH_BROWSER_BOOT_LOG: path.join('X:', 'elsewhere', 'trace.log') }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), path.join('X:', 'elsewhere', 'trace.log'))
  })
})

test('the literal "off" disables the file instead of naming one', () => {
  withEnv({ DSH_BROWSER_BOOT_LOG: 'off' }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), '')
  })
})

test('an empty override falls back to the default rather than writing nowhere', () => {
  withEnv({ DSH_HOME: path.join('X:', 'harness'), DSH_BROWSER_BOOT_LOG: '' }, () => {
    assert.equal(logFile('browser-boot.log', 'DSH_BROWSER_BOOT_LOG'), path.join('X:', 'harness', 'logs', 'browser-boot.log'))
  })
})
