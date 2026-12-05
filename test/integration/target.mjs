/**
 * Drives the manager directly to prove that every element-naming tool accepts a
 * CSS selector as well as a snapshot index.
 *
 * The tool schemas only change after a host restart, but the manager layer can be
 * exercised right now — this is that exercise. Requires the fixture page:
 *
 *   node test/fixtures/serve.mjs          # in another shell
 *   node test/integration/target.mjs
 */

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
// A separate profile: the live DSH browser holds the default one and Edge will
// not share it between processes.
const manager = new BrowserManager({
  config: { mode: 'headless', idleShutdownMinutes: 0, profileDir: join(tmpdir(), 'dsh-eb-target-test') },
  logger: silent,
})
const sid = 'integration-target'
const base = process.env.FIXTURE_BASE ?? 'http://127.0.0.1:8899/'

const results = []
const step = async (name, fn) => {
  try {
    const value = await fn()
    results.push({ name, ok: true, value })
    console.log(`ok   ${name}`)
    return value
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
    console.log(`FAIL ${name}: ${error.message}`)
    throw error
  }
}

try {
  await step('navigate', () => manager.navigate(sid, base))

  await step('fill by selector', async () => {
    const out = await manager.fill(sid, { selector: '#text' }, '选择器写入')
    assert.equal(out.value, '选择器写入')
    return out
  })

  await step('type by selector', async () => {
    await manager.type(sid, { selector: '#text' }, '')
    return manager.evaluate(sid, `document.getElementById('text').value`)
  })

  await step('select by selector', async () => {
    const out = await manager.select(sid, { selector: '#sel' }, 'cherry')
    assert.equal(out.value, 'cherry')
    return out
  })

  await step('check by selector', async () => {
    const out = await manager.check(sid, { selector: '#cb' }, true)
    assert.equal(out.changed, true)
    const on = await manager.evaluate(sid, `document.getElementById('cb').checked`)
    assert.equal(on, true)
    return out
  })

  await step('check is idempotent', async () => {
    const out = await manager.check(sid, { selector: '#cb' }, true)
    assert.equal(out.changed, false)
    return out
  })

  await step('hover by selector', async () => {
    const out = await manager.hover(sid, { selector: '#hoverme' })
    const hot = await manager.evaluate(sid, `document.getElementById('hoverme').className`)
    assert.equal(hot, 'hot')
    return { out, hot }
  })

  await step('click by selector reports verified', async () => {
    const out = await manager.click(sid, { selector: '#bclick' })
    assert.equal(out.verified, true, 'a click that landed must be reported as verified')
    const count = await manager.evaluate(sid, `document.getElementById('count').textContent`)
    assert.match(count, /click=1/)
    return { count, verified: out.verified }
  })

  await step('clickSelector takes the same guarded path', async () => {
    // clickSelector used to dispatch directly, which skipped the stale-point
    // guard and the verified report. It must not diverge again.
    const out = await manager.clickSelector(sid, '#bclick')
    assert.equal(out.verified, true)
    return { verified: out.verified }
  })

  await step('click by index still works', async () => {
    const shot = await manager.snapshot(sid, { maxChars: 0 })
    const again = shot.elements.find((el) => el.label === '点我计数')
    assert.ok(again, 'the click counter should be in the snapshot')
    await manager.click(sid, again.index)
    const count = await manager.evaluate(sid, `document.getElementById('count').textContent`)
    // Two earlier clicks already landed (selector, then clickSelector).
    assert.match(count, /click=3/)
    return { index: again.index, count }
  })

  await step('drag by selector', async () => {
    await manager.drag(sid, { selector: '#dragsrc' }, { selector: '#dragdst' })
    const log = await manager.evaluate(sid, `document.getElementById('log').textContent`)
    assert.equal(log, 'drop received')
    return log
  })

  await step('upload by selector', async () => {
    const out = await manager.upload(sid, { selector: '#file' }, ['package.json'])
    const log = await manager.evaluate(sid, `document.getElementById('log').textContent`)
    assert.equal(log, 'file selected: package.json')
    return out
  })

  await step('a wrong selector fails readably', async () => {
    let message = ''
    try {
      await manager.click(sid, { selector: '#does-not-exist' })
    } catch (error) {
      message = error.message
    }
    assert.match(message, /no element matches/)
    return message
  })

  const failed = results.filter((r) => r.ok !== true)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  process.exitCode = failed.length === 0 ? 0 : 1
} catch {
  const failed = results.filter((r) => r.ok !== true)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  process.exitCode = 1
} finally {
  await manager.stop().catch(() => {})
}
