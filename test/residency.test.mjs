import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_IDLE_MINUTES, DEFAULT_MAX_LIVE, Residency } from '../lib/residency.js'

/** A residency with a controllable setup. */
function make(options = {}) {
  return new Residency({ idleMinutes: 15, maxLive: 3, ...options })
}

/**
 * Set one session's last-use stamp explicitly.
 *
 * `touch()` reads the wall clock, so a test that wants to jump forward in time has
 * to write the stamp rather than try to make `Date.now()` lie.
 */
function age(policy, sessionId, msAgo) {
  policy.lastUsed.set(sessionId, Date.now() - msAgo)
}

test('a fresh guest is never reclaimed — no record means "just now"', () => {
  const policy = make()
  // No touch() at all: this is a panel that just mounted and has not been called.
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() }), [])
})

test('an unpinned session is reclaimed once the idle window passes', () => {
  const policy = make({ idleMinutes: 15 })
  policy.touch('a')
  // 14 minutes: still inside the window.
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() + 14 * 60_000 }), [])
  // 16 minutes: past it.
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() + 16 * 60_000 }), ['a'])
})

test('a pinned session survives any amount of idleness', () => {
  const policy = make({ idleMinutes: 1 })
  policy.setPinned('a', true)
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() + 24 * 60 * 60_000 }), [])
})

test('a call in flight is never reclaimed, however old the last touch', () => {
  const policy = make({ idleMinutes: 1 })
  policy.enter('a')
  // Even a long-running call must not be judged by the clock.
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() + 60 * 60_000 }), [])
  policy.leave('a')
  // Once it leaves, the clock applies again.
  age(policy, 'a', 2 * 60_000)
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() }), ['a'])
})

test('a hand-over waiting on a person keeps its browser', () => {
  const policy = make({ idleMinutes: 1 })
  age(policy, 'a', 60 * 60_000)
  assert.deepEqual(policy.reap({ live: ['a'], hasPendingHuman: (id) => id === 'a', now: Date.now() }), [])
})

test('the page someone is looking at is never closed under them', () => {
  const policy = make({ idleMinutes: 1 })
  age(policy, 'a', 60 * 60_000)
  assert.deepEqual(policy.reap({ live: ['a'], isWatching: (id) => id === 'a', now: Date.now() }), [])
})

test('mode "off" reclaims everything regardless of pinning', () => {
  const policy = make({ mode: 'off' })
  policy.setPinned('a', true)
  policy.touch('a')
  assert.deepEqual(policy.reap({ live: ['a', 'b'], now: Date.now() }), ['a', 'b'])
  assert.equal(policy.wantsReal(true), false)
})

test('mode "always" keeps every conversation, up to the ceiling', () => {
  const policy = make({ mode: 'always', maxLive: 5 })
  const now = Date.now()
  for (const id of ['a', 'b', 'c']) policy.touch(id)
  assert.deepEqual(policy.reap({ live: ['a', 'b', 'c'], now }), [])
})

test('the ceiling evicts the least recently used browser first', () => {
  const policy = make({ mode: 'always', maxLive: 2 })
  age(policy, 'old', 5000)
  age(policy, 'mid', 3000)
  age(policy, 'new', 1000)
  assert.deepEqual(policy.reap({ live: ['old', 'mid', 'new'], now: Date.now() }), ['old'])
})

test('the ceiling prefers evicting unpinned over pinned', () => {
  const policy = make({ mode: 'always', maxLive: 2 })
  policy.setPinned('pinned-old', true)
  // Older than everything, but pinned: the promise wins over the clock.
  age(policy, 'pinned-old', 9000)
  age(policy, 'loose', 5000)
  age(policy, 'fresh', 1000)
  const doomed = policy.reap({ live: ['pinned-old', 'loose', 'fresh'], now: Date.now() })
  assert.deepEqual(doomed, ['loose'])
  assert.ok(!doomed.includes('pinned-old'))
})

test('a pinned browser is the last thing evicted when only pinned ones remain', () => {
  const policy = make({ mode: 'always', maxLive: 1 })
  policy.setPinned('older', true)
  policy.setPinned('newer', true)
  age(policy, 'older', 9000)
  age(policy, 'newer', 1000)
  assert.deepEqual(policy.reap({ live: ['older', 'newer'], now: Date.now() }), ['older'])
})

test('maxLive 0 means no ceiling at all', () => {
  const policy = make({ mode: 'always', maxLive: 0 })
  const live = ['a', 'b', 'c', 'd', 'e', 'f']
  const now = Date.now()
  for (const id of live) policy.touch(id)
  assert.deepEqual(policy.reap({ live, now }), [])
})

test('enter/leave are counted, so overlapping calls stay protected', () => {
  const policy = make({ idleMinutes: 1 })
  policy.enter('a')
  policy.enter('a')
  policy.leave('a')
  assert.equal(policy.busy('a'), true)
  assert.deepEqual(policy.reap({ live: ['a'], now: Date.now() + 60 * 60_000 }), [])
  policy.leave('a')
  assert.equal(policy.busy('a'), false)
})

test('leave without a matching enter does not leave a negative counter behind', () => {
  const policy = make()
  policy.leave('a')
  assert.equal(policy.busy('a'), false)
})

test('configure applies a settings change without dropping pins', () => {
  const policy = make({ idleMinutes: 15 })
  policy.setPinned('a', true)
  policy.configure({ mode: 'off', idleMinutes: 5, maxLive: 1 })
  assert.equal(policy.mode, 'off')
  assert.equal(policy.idleMs, 5 * 60_000)
  assert.equal(policy.maxLive, 1)
  assert.equal(policy.isPinned('a'), true)
})

test('forget removes every trace of a disposed session', () => {
  const policy = make()
  policy.setPinned('a', true)
  policy.enter('a')
  policy.forget('a')
  assert.equal(policy.isPinned('a'), false)
  assert.equal(policy.busy('a'), false)
  assert.equal(policy.lastUsed.has('a'), false)
})

test('a nonsense mode falls back to on-demand instead of failing open', () => {
  const policy = new Residency({ mode: 'nonsense' })
  assert.equal(policy.mode, 'on-demand')
})

test('defaults match the documented behaviour', () => {
  const policy = new Residency({})
  assert.equal(policy.idleMs, DEFAULT_IDLE_MINUTES * 60_000)
  assert.equal(policy.maxLive, DEFAULT_MAX_LIVE)
  assert.equal(policy.mode, 'on-demand')
})

test('on-demand is the only mode that calls a mounted guest "real"', () => {
  assert.equal(make({ mode: 'on-demand' }).wantsReal(true), true)
  assert.equal(make({ mode: 'always' }).wantsReal(true), true)
  assert.equal(make({ mode: 'off' }).wantsReal(true), false)
  // No guest, no claim: the headless tab is what answers.
  assert.equal(make({ mode: 'on-demand' }).wantsReal(false), false)
})
