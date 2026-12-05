/**
 * Residence policy: which conversation gets to keep a real browser, and when one
 * is let go.
 *
 * The rule this module exists to enforce is narrow and absolute:
 *
 * > A browser is **either** the panel's real one **or** the headless tab for the
 * > whole life of one job. It never changes sides in the middle.
 *
 * Changing sides mid-job is not a degradation, it is amnesia: the agent navigates,
 * snapshots, then clicks against a page that does not exist in the tab it is now
 * talking to. That failure has no error message — it just quietly acts on the
 * wrong page, which is exactly the sort of bug that reads as "the model is dumb".
 *
 * So "save memory" may only ever mean **close the real browser**, never "switch to
 * the other one". Closing is safe and reversible: the workspace partition outlives
 * the guest (`DesktopBrowserGuests.release` keeps storage), so reopening restores
 * every login; only the page has to load again.
 *
 * Five things keep a real browser alive:
 *
 * 1. **pinned** — the human ticked the box. Nothing automatic overrules this.
 * 2. **in flight** — a tool call is using it right now.
 * 3. **waiting on a person** — `ask_human` has not been answered.
 * 4. **being watched** — the panel is on screen in front of someone.
 * 5. **recently used** — within the idle window.
 *
 * Everything else is fair game for the sweeper.
 *
 * @module dsh-embedded-browser/residency
 */

/** Default idle window before an unpinned browser is reclaimed, in minutes. */
export const DEFAULT_IDLE_MINUTES = 15

/** Default ceiling on concurrently kept real browsers. */
export const DEFAULT_MAX_LIVE = 3

/**
 * What "the real browser" means for this deployment.
 *
 * - `always` — every conversation that touches the browser keeps a real one.
 * - `on-demand` — a real one appears when used, and is reclaimed once idle.
 * - `off` — never route to a real browser; the headless tab answers everything.
 *   Useful for unattended batch work where nothing is ever looked at.
 */
export const MODES = ['always', 'on-demand', 'off']

/** Normalize a mode string, falling back to the safe default. */
export function normalizeMode(value) {
  return MODES.includes(value) ? value : 'on-demand'
}

/** Clamp a number into `[min, max]`, treating non-numbers as the fallback. */
function clamp(value, min, max, fallback) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, numeric))
}

/**
 * Tracks per-session liveness and decides who gets reclaimed.
 *
 * This class holds no timers and touches no browser: it is a bookkeeper so the
 * answer to "may this go?" can be unit-tested without an Electron around it.
 */
export class Residency {
  /**
   * @param options - mode, idle window, ceiling, logger, and the reclaim callback.
   */
  constructor({ mode, idleMinutes, maxLive, logger, onReclaim } = {}) {
    this.mode = normalizeMode(mode)
    this.idleMs = clamp(idleMinutes, 0, 24 * 60, DEFAULT_IDLE_MINUTES) * 60_000
    this.maxLive = Math.round(clamp(maxLive, 0, 64, DEFAULT_MAX_LIVE))
    this.logger = logger
    this.onReclaim = onReclaim ?? (() => {})

    /** sessionId -> true when the human pinned it. */
    this.pinned = new Set()
    /** sessionId -> last time anything used it (ms). */
    this.lastUsed = new Map()
    /** sessionId -> number of tool calls currently inside it. */
    this.inFlight = new Map()
  }

  /** Apply a settings change without dropping any live state. */
  configure({ mode, idleMinutes, maxLive } = {}) {
    if (mode !== undefined) this.mode = normalizeMode(mode)
    if (idleMinutes !== undefined) this.idleMs = clamp(idleMinutes, 0, 24 * 60, DEFAULT_IDLE_MINUTES) * 60_000
    if (maxLive !== undefined) this.maxLive = Math.round(clamp(maxLive, 0, 64, DEFAULT_MAX_LIVE))
  }

  /** Mark one session as used right now. */
  touch(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this.lastUsed.set(sessionId, Date.now())
  }

  /** A tool call entered this session: it must not be reclaimed until it leaves. */
  enter(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this.inFlight.set(sessionId, (this.inFlight.get(sessionId) ?? 0) + 1)
    this.touch(sessionId)
  }

  /** A tool call left this session (always paired with {@link enter}). */
  leave(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const count = (this.inFlight.get(sessionId) ?? 1) - 1
    if (count <= 0) this.inFlight.delete(sessionId)
    else this.inFlight.set(sessionId, count)
    this.touch(sessionId)
  }

  /** Whether a session is mid-call. */
  busy(sessionId) {
    return (this.inFlight.get(sessionId) ?? 0) > 0
  }

  /** Pin or unpin one session (the panel's tick box). */
  setPinned(sessionId, pinned) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (pinned === true) this.pinned.add(sessionId)
    else this.pinned.delete(sessionId)
    this.touch(sessionId)
    return this.pinned.has(sessionId)
  }

  /** Whether the human pinned this session. */
  isPinned(sessionId) {
    return this.pinned.has(sessionId)
  }

  /** Forget a session entirely (it was disposed or its browser closed). */
  forget(sessionId) {
    this.pinned.delete(sessionId)
    this.lastUsed.delete(sessionId)
    this.inFlight.delete(sessionId)
  }

  /**
   * Whether this session should be driving a real panel browser.
   *
   * `off` is the one mode that refuses one outright; the other two both say yes
   * once a guest exists, because "a guest exists" already means the panel is
   * mounted. The difference between them is only *how long* it survives, which is
   * {@link reap}'s business, not this predicate's.
   */
  wantsReal(guestReady) {
    if (this.mode === 'off') return false
    return guestReady === true
  }

  /**
   * Choose the sessions to reclaim right now.
   *
   * @param state - live sessions (those with a mounted guest), plus the questions
   *   only the caller can answer: is a person waiting, is it on screen.
   * @param now - clock injection for tests.
   * @returns the session ids whose real browser should be closed.
   */
  reap({ live = [], hasPendingHuman = () => false, isWatching = () => false, now = Date.now() } = {}) {
    const doomed = []
    const survivors = []

    for (const sessionId of live) {
      if (this.mode === 'off') {
        doomed.push(sessionId)
        continue
      }
      if (this.mode === 'always') {
        // Every conversation keeps its browser; the ceiling still applies, or
        // `always` on a busy host is just an out-of-memory button.
        survivors.push(sessionId)
        continue
      }
      if (this.pinned.has(sessionId) === true) {
        survivors.push(sessionId)
        continue
      }
      // A call in flight, an unanswered hand-over, or a human looking at the page
      // all mean the browser is *in use* — closing it there is the amnesia bug.
      if (this.busy(sessionId) === true) {
        survivors.push(sessionId)
        continue
      }
      if (hasPendingHuman(sessionId) === true) {
        survivors.push(sessionId)
        continue
      }
      if (isWatching(sessionId) === true) {
        survivors.push(sessionId)
        continue
      }
      const used = this.lastUsed.get(sessionId)
      // Never used and never touched: this is a freshly mounted panel whose guest
      // has not been called yet, so treat "no record" as "just now" rather than as
      // infinitely old.
      const idleFor = used === undefined ? 0 : now - used
      if (idleFor < this.idleMs) {
        survivors.push(sessionId)
        continue
      }
      doomed.push(sessionId)
    }

    // The ceiling is a separate, harsher rule: it applies to pinned sessions too,
    // because "pinned" is a promise about *this* conversation, not a licence to
    // hold every one of them forever. Oldest unpinned go first; if only pinned ones
    // remain over the line, the oldest of those goes.
    if (this.mode !== 'off' && this.maxLive > 0 && survivors.length > this.maxLive) {
      const order = [...survivors].sort((a, b) => {
        const pinA = this.pinned.has(a) ? 1 : 0
        const pinB = this.pinned.has(b) ? 1 : 0
        if (pinA !== pinB) return pinA - pinB
        return (this.lastUsed.get(a) ?? 0) - (this.lastUsed.get(b) ?? 0)
      })
      const over = order.length - this.maxLive
      for (let index = 0; index < over; index += 1) doomed.push(order[index])
    }

    return doomed
  }

  /** Human-readable snapshot for `/state` and the settings dialog. */
  describe() {
    return {
      mode: this.mode,
      idleMinutes: Math.round(this.idleMs / 60_000),
      maxLive: this.maxLive,
      pinned: [...this.pinned],
    }
  }
}
