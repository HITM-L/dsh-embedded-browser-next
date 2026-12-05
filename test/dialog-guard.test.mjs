import test from 'node:test'
import assert from 'node:assert/strict'
import { BrowserManager } from '../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
const manager = () => new BrowserManager({ config: {}, logger: silent })

test('an open dialog is named instead of surfacing a CDP input timeout', () => {
  // Without this guard the click reaches CDP, Chromium ignores it because the
  // renderer is suspended, and the caller gets only "failed: timeout".
  const m = manager()
  m.sessions.set('s', { pendingDialog: { type: 'confirm', message: '确定吗？' } })

  assert.throws(
    () => m.assertNoPendingDialog('s'),
    (error) => {
      assert.match(error.message, /confirm/)
      assert.match(error.message, /确定吗/)
      assert.match(error.message, /browser_embedded_dialog/)
      return true
    },
  )
})

test('a dialog without a message still reports its type', () => {
  const m = manager()
  m.sessions.set('s', { pendingDialog: { type: 'beforeunload' } })
  assert.throws(() => m.assertNoPendingDialog('s'), /beforeunload/)
})

test('a page with no dialog passes the guard', () => {
  const m = manager()
  m.sessions.set('s', { pendingDialog: undefined })
  assert.doesNotThrow(() => m.assertNoPendingDialog('s'))
})

test('an unknown session passes the guard rather than masking the real error', () => {
  const m = manager()
  assert.doesNotThrow(() => m.assertNoPendingDialog('never-opened'))
})
