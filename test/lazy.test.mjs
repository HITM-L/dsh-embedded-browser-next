/**
 * The lazy tool gate.
 *
 * The ten `browser_embedded_*` schemas are billed on every request, so they stay
 * unpublished until something proves a browser is in play. The gate has three
 * ways in and every one of them failed at least once in production, so all three
 * are pinned here rather than trusted.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { armLazyTools, SKILL_NAME } from '../lib/lazy.js'

function makeCtx({ sessions = [] } = {}) {
  const listeners = []
  const disposed = []
  const ctx = {
    on(event, handler) {
      listeners.push({ event, handler })
      return () => disposed.push(event)
    },
    inject(_names, callback) {
      callback({ sessions: { list: () => sessions } })
    },
  }
  const fire = (event, ...args) => {
    for (const listener of listeners) {
      if (listener.event === event) listener.handler(...args)
    }
  }
  return { ctx, fire, listeners, disposed }
}

function counter() {
  let calls = 0
  const register = () => {
    calls += 1
    return () => {}
  }
  return { register, count: () => calls }
}

test('a successful browser-use skill call publishes the suite', () => {
  const { ctx, fire } = makeCtx()
  const suite = counter()
  armLazyTools(ctx, suite.register)
  assert.equal(suite.count(), 0, 'nothing is published before the proof')
  fire('tools/result', { name: 'skill', arguments: { name: SKILL_NAME } }, { isError: false })
  assert.equal(suite.count(), 1)
})

test('a failed skill call proves nothing', () => {
  const { ctx, fire } = makeCtx()
  const suite = counter()
  armLazyTools(ctx, suite.register)
  fire('tools/result', { name: 'skill', arguments: { name: SKILL_NAME } }, { isError: true })
  assert.equal(suite.count(), 0)
})

test('another skill does not open the gate', () => {
  const { ctx, fire } = makeCtx()
  const suite = counter()
  armLazyTools(ctx, suite.register)
  fire('tools/result', { name: 'skill', arguments: { name: 'office' } }, { isError: false })
  assert.equal(suite.count(), 0)
})

test('a non-skill tool does not open the gate', () => {
  const { ctx, fire } = makeCtx()
  const suite = counter()
  armLazyTools(ctx, suite.register)
  fire('tools/result', { name: 'read', arguments: { name: SKILL_NAME } }, { isError: false })
  assert.equal(suite.count(), 0)
})

test('opening twice still registers the suite once', () => {
  const { ctx, fire } = makeCtx()
  const suite = counter()
  armLazyTools(ctx, suite.register)
  const exec = { name: 'skill', arguments: { name: SKILL_NAME } }
  fire('tools/result', exec, { isError: false })
  fire('tools/result', exec, { isError: false })
  assert.equal(suite.count(), 1)
})

test('a registration failure is reported and never retried in a loop', () => {
  const { ctx, fire } = makeCtx()
  const warnings = []
  let attempts = 0
  const register = () => {
    attempts += 1
    throw new Error('duplicate tool name')
  }
  armLazyTools(ctx, register, { logger: { warn: (message) => warnings.push(message) } })
  fire('tools/result', { name: 'skill', arguments: { name: SKILL_NAME } }, { isError: false })
  fire('tools/result', { name: 'skill', arguments: { name: SKILL_NAME } }, { isError: false })
  assert.equal(attempts, 2, 'a failed open leaves the gate shut, so the next proof retries once more')
  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /duplicate tool name/)
})

test('the replay opens the gate when a past session already used the skill', () => {
  const events = [
    { type: 'tool/call', data: { name: 'skill', arguments: { name: SKILL_NAME }, callId: 'c1' } },
    { type: 'tool/result', data: { message: { isError: false, callId: 'c1' } } },
  ]
  const { ctx } = makeCtx({ sessions: [{ events }] })
  const suite = counter()
  armLazyTools(ctx, suite.register)
  assert.equal(suite.count(), 1, 'a reload must not lose a gate a past session opened')
})

test('a slash command in a past session also opens the replay', () => {
  const events = [{ type: 'message', data: { source: { kind: 'skill-invocation', name: SKILL_NAME } } }]
  const { ctx } = makeCtx({ sessions: [{ events }] })
  const suite = counter()
  armLazyTools(ctx, suite.register)
  assert.equal(suite.count(), 1)
})

test('the replay stays shut when the past session only failed the skill', () => {
  const events = [
    { type: 'tool/call', data: { name: 'skill', arguments: { name: SKILL_NAME }, callId: 'c1' } },
    { type: 'tool/result', data: { message: { isError: true, callId: 'c1' } } },
  ]
  const { ctx } = makeCtx({ sessions: [{ events }] })
  const suite = counter()
  armLazyTools(ctx, suite.register)
  assert.equal(suite.count(), 0)
})

test('a malformed session log is skipped instead of taking the plugin down', () => {
  const { ctx } = makeCtx({ sessions: [{ events: null }, { events: 'not-an-array' }, {}] })
  const suite = counter()
  armLazyTools(ctx, suite.register)
  assert.equal(suite.count(), 0)
})

test('disposing removes every listener it added', () => {
  const { ctx, disposed, listeners } = makeCtx()
  const suite = counter()
  const dispose = armLazyTools(ctx, suite.register)
  assert.equal(listeners.length, 3, 'three host events; the replay is an injected callback, not a listener')
  dispose()
  assert.equal(disposed.length, 3)
})
