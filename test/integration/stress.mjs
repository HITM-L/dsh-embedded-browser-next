/**
 * Stress run: pushes the element-targeting layer at the places where a
 * position-based handle normally breaks.
 *
 * Requires the fixture server: `node test/fixtures/serve.mjs`
 * Then: `node test/integration/stress.mjs`
 */

import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserManager } from '../../lib/browser.js'

const silent = { info() {}, warn() {}, error() {}, debug() {} }
// A separate profile: the live DSH browser holds the default one and Edge will
// not share it between processes.
const manager = new BrowserManager({
  config: { mode: 'headless', idleShutdownMinutes: 0, profileDir: join(tmpdir(), 'dsh-eb-stress-test') },
  logger: silent,
})
const sid = 'stress'
const base = (process.env.FIXTURE_BASE ?? 'http://127.0.0.1:8899/') + 'stress.html'
const results = []
const last = () => manager.evaluate(sid, 'window.__state.last')

async function step(name, fn) {
  const started = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Date.now() - started, detail })
    const extra = detail === undefined || detail === null ? '' : ` ${JSON.stringify(detail).slice(0, 140)}`
    console.log(`ok   ${name} (${Date.now() - started}ms)${extra}`)
    return detail
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, error: error.message })
    console.log(`FAIL ${name}: ${error.message}`)
    return null
  }
}

try {
  await step('load stress page', () => manager.navigate(sid, base))

  // ---------------------------------------------------------------- indexing
  await step('130 elements: snapshot stays bounded and fast', async () => {
    const started = Date.now()
    const shot = await manager.snapshot(sid, { maxChars: 4000 })
    const ms = Date.now() - started
    // The default element budget is 80 on purpose: an unbounded inventory of a
    // heavy page is an unbounded prompt. Raising it is the caller's choice.
    assert.ok(shot.elements.length > 60, `expected a substantial inventory, got ${shot.elements.length}`)
    assert.ok(ms < 5000, `snapshot took ${ms}ms`)
    assert.ok(shot.text.length <= 4000, 'text should be capped by maxChars')
    return { elements: shot.elements.length, text: shot.text.length, ms }
  })

  await step('the inventory can be raised when the caller needs everything', async () => {
    const shot = await manager.snapshot(sid, { maxChars: 0, maxElements: 400 })
    assert.ok(shot.elements.length > 100, `expected >100 with maxElements=400, got ${shot.elements.length}`)
    return { elements: shot.elements.length }
  })

  await step('a reorder keeps the index valid — the marker rides the node', async () => {
    const shot = await manager.snapshot(sid, { maxChars: 0, maxElements: 400 })
    const item0 = shot.elements.find((el) => el.label === 'item-0')
    assert.ok(item0, 'item-0 should be in the snapshot')
    await manager.click(sid, { selector: '#shuffle' })
    await manager.click(sid, item0.index)
    assert.equal(await last(), 'item-0', 'the index marker should follow the node through a reorder')
    return { index: item0.index }
  })

  await step('a rebuild invalidates the index but not the selector', async () => {
    const shot = await manager.snapshot(sid, { maxChars: 0, maxElements: 400 })
    const item0 = shot.elements.find((el) => el.label === 'item-0')
    assert.ok(item0, 'item-0 should be in the snapshot')
    await manager.click(sid, { selector: '#rebuild' })

    let message = ''
    try {
      await manager.click(sid, item0.index)
    } catch (error) {
      message = error.message
    }
    assert.match(message, /gone|no element/, 'the old index must fail once the nodes were replaced')

    await manager.click(sid, { selector: '#item-0' })
    assert.equal(await last(), 'item-0', 'the selector must survive the rebuild')
    return { staleIndex: item0.index, message }
  })

  // ---------------------------------------------------------------- selectors
  await step('selector with an escaped id (dots and colons)', async () => {
    await manager.click(sid, { selector: '#a\\.b\\:c' })
    assert.equal(await last(), 'a.b:c')
    return await last()
  })

  await step('selector with a Chinese id', async () => {
    await manager.click(sid, { selector: '#中文按钮' })
    assert.equal(await last(), '中文按钮')
    return await last()
  })

  await step('selector escaping a double quote inside an attribute', async () => {
    await manager.click(sid, { selector: '[data-x="he said \\"hi\\""]' })
    assert.equal(await last(), 'quote-btn')
    return await last()
  })

  await step('escaped dot does not degrade into a different element', async () => {
    await manager.click(sid, { selector: '#btn-7' })
    assert.equal(await last(), 'btn-7')
    return await last()
  })

  // ------------------------------------------------------------------ timing
  await step('clicking a not-yet-existing element fails readably', async () => {
    let message = ''
    try {
      await manager.click(sid, { selector: '#late-real' })
    } catch (error) {
      message = error.message
    }
    assert.match(message, /no element matches/)
    return message
  })

  await step('waitFor then click the element that appeared later', async () => {
    await manager.waitFor(sid, { op: 'selector', selector: '#late-real', timeoutMs: 5000 })
    await manager.click(sid, { selector: '#late-real' })
    assert.equal(await last(), 'late-real')
    return await last()
  })

  // -------------------------------------------------------------- structure
  await step('a button nested 12 levels deep is reachable', async () => {
    await manager.click(sid, { selector: '#deep-btn' })
    assert.equal(await last(), 'deep-btn')
    return await last()
  })

  await step('a button inside a scrolled container is scrolled into view first', async () => {
    await manager.click(sid, { selector: '#deep-target' })
    assert.equal(await last(), 'deep-target')
    const scrollTop = await manager.evaluate(sid, `document.getElementById('scroller').scrollTop`)
    assert.ok(scrollTop > 0, 'the container should have scrolled')
    return { scrollTop }
  })

  await step('five identical elements: the first one is what a bare selector hits', async () => {
    await manager.click(sid, { selector: '.dup' })
    assert.equal(await last(), 'dup0')
    return await last()
  })

  await step('an nth-child selector reaches a later duplicate', async () => {
    await manager.click(sid, { selector: '#dups .dup:nth-child(4)' })
    assert.equal(await last(), 'dup3')
    return await last()
  })

  // -------------------------------------------------------- churn stability
  await step('20 clicks while the DOM mutates every 50ms', async () => {
    await manager.click(sid, { selector: '#churn' })
    let misses = 0
    for (let i = 0; i < 20; i += 1) {
      const out = await manager.click(sid, { selector: '#btn-50' })
      const got = await last()
      if (got !== 'btn-50') {
        misses += 1
        // A miss must never be silent: the point was re-measured, the click was
        // dispatched, and the page still moved it. Say so instead of lying.
        assert.equal(out.verified, false, `iteration ${i} missed but reported verified=true`)
      }
    }
    await manager.click(sid, { selector: '#churn' })
    // A page reflowing every 50ms beats a measure-then-dispatch round-trip
    // sometimes; that is a property of coordinate clicking, not a defect. What
    // must hold is that every miss is reported.
    assert.ok(misses <= 3, `expected at most 3 reported misses out of 20, got ${misses}`)
    const churnCount = await manager.evaluate(sid, 'document.getElementById("churn-count").textContent')
    return { misses, churnCount }
  })

  // ------------------------------------------------------------ hidden node
  await step('a display:none element is refused rather than clicked at (0,0)', async () => {
    let message = ''
    try {
      await manager.click(sid, { selector: '#hidden' })
    } catch (error) {
      message = error.message
    }
    assert.match(message, /zero size|hidden/i)
    assert.doesNotMatch(message, /^$/)
    return { refused: true, message }
  })

  // ------------------------------------------------------------- edge cases
  await step('an invalid CSS selector reports a parse error, not a hang', async () => {
    let message = ''
    try {
      await manager.click(sid, { selector: '###' })
    } catch (error) {
      message = error.message
    }
    assert.notEqual(message, '')
    return message
  })

  await step('a selector matching nothing names the selector back', async () => {
    let message = ''
    try {
      await manager.click(sid, { selector: '#nothing-here' })
    } catch (error) {
      message = error.message
    }
    assert.match(message, /#nothing-here/)
    return message
  })

  const failed = results.filter((r) => r.ok !== true)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  if (failed.length > 0) for (const f of failed) console.log(`  FAILED: ${f.name} — ${f.error}`)
  process.exitCode = failed.length === 0 ? 0 : 1
} catch (error) {
  console.log(`\naborted: ${error.message}`)
  process.exitCode = 1
} finally {
  await manager.stop().catch(() => {})
}
