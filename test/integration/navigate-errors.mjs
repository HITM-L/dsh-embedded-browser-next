/**
 * Checks that an unreachable host reports a network reason instead of a load
 * timeout, and that a reachable host still navigates.
 *
 *   node test/integration/navigate-errors.mjs
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
// A separate profile: the live DSH browser already holds the default one, and
// Edge refuses to share it between processes.
const manager = new BrowserManager({
  config: { mode: 'headless', idleShutdownMinutes: 0, profileDir: join(tmpdir(), 'dsh-eb-navigate-test') },
  logger: silent,
})
const sid = 'navigate-errors'

async function attempt(url) {
  const started = Date.now()
  try {
    const status = await manager.navigate(sid, url)
    return { url, ok: true, ms: Date.now() - started, landed: status?.session?.url }
  } catch (error) {
    return { url, ok: false, ms: Date.now() - started, message: error.message }
  }
}

try {
  // `.invalid` is reserved by RFC 2606 and never resolves, so this stays a
  // genuinely unreachable host. The previous choice was a real site, and when
  // that site became reachable the test started failing for the wrong reason.
  const bad = await attempt('https://dsh-embedded-browser-test.invalid/')
  const good = await attempt('https://cn.bing.com/')

  console.log('unreachable:', JSON.stringify(bad, null, 1))
  console.log('reachable  :', JSON.stringify(good, null, 1))

  let pass = true
  if (bad.ok) {
    console.log('FAIL: an unreachable host reported success')
    pass = false
  } else if (/cdp Page\.navigate failed: timeout/i.test(bad.message)) {
    console.log('FAIL: still reporting the old opaque timeout')
    pass = false
  }
  if (!good.ok) {
    console.log('FAIL: a reachable host failed')
    pass = false
  }

  console.log(pass ? '\nPASS' : '\nFAIL')
  process.exitCode = pass ? 0 : 1
} finally {
  await manager.stop().catch(() => {})
}
