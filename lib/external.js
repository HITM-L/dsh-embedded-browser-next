/**
 * Handing a page to the human's own browser.
 *
 * The panel's page lives in a leased `<webview>`: as far as logins and rendering
 * go it *is* a browser, but it is not an OS window, and the Desktop bridge cannot
 * re-home a guest into one — `DesktopBrowserBridge` is `acquire`, `release` and
 * `onOpenRequested`, nothing else. So "open this somewhere I can use passkeys and
 * the rest" can only mean a **second** browser, which starts with an empty login
 * store. The panel copy says so; this module only performs the hand-off.
 *
 * Nothing here parses arguments through a shell: the URL goes in as one argv
 * entry, and the scheme is checked first so a page cannot talk the plugin into
 * opening `file:` or a `javascript:` URL.
 *
 * @module dsh-embedded-browser/external
 */

import { spawn } from 'node:child_process'

/** Schemes a human-facing browser can be asked to open. */
const OPENABLE = new Set(['http:', 'https:'])

/**
 * Validate and canonicalize a URL meant for the system browser.
 *
 * @param value - candidate URL.
 * @returns the absolute `http(s)` URL as the browser should receive it.
 * @throws a 400-tagged error, because every caller is an HTTP route.
 */
export function normalizeExternalUrl(value) {
  const bad = (message) => {
    const error = new Error(message)
    error.status = 400
    return error
  }
  if (typeof value !== 'string' || value.trim() === '') throw bad('url is required')
  let parsed
  try {
    parsed = new URL(value.trim())
  } catch {
    throw bad('url must be an absolute URL')
  }
  if (!OPENABLE.has(parsed.protocol)) throw bad(`cannot open ${parsed.protocol} in a browser`)
  // A control character would be interpreted by the shell's own quoting rules on
  // the way out; `URL` already encodes them, so this is the last line of defence.
  if (/[\u0000-\u001f\u007f]/.test(parsed.href)) throw bad('url contains control characters')
  return parsed.href
}

/**
 * The command that opens a URL in the default browser on this platform.
 *
 * @param platform - `process.platform`, injectable so the mapping is testable.
 * @param url - already normalized URL.
 * @returns `[command, args]`.
 */
export function openerFor(platform, url) {
  // `rundll32 url.dll,FileProtocolHandler` hands the URL straight to the shell's
  // own protocol handler. Nothing between here and the browser parses it as a
  // command line, which is the whole point.
  //
  // Measured 2026-11-30, the previous form was an injection: `cmd.exe /c start`
  // re-parses its arguments, Node quotes an argument only when it contains a
  // space or a quote, and `new URL().href` percent-encodes exactly those two. So
  // `https://e.test/?a=1&ver` reached `cmd` unquoted: `cmd` split on `&` and ran
  // `ver`. Every multi-parameter URL also lost everything after the first `&`.
  if (platform === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
  if (platform === 'darwin') return ['open', [url]]
  return ['xdg-open', [url]]
}

/**
 * Open a URL in the human's default browser and return the URL that was opened.
 *
 * Fire-and-forget by design: the panel asked for a hand-off, not for a child to
 * babysit. A browser that fails to launch must not turn into an unhandled `error`
 * event, so the child is detached, unreffed, and its error is swallowed.
 *
 * @param url - candidate URL.
 * @param options - platform and spawn override (tests).
 * @returns the normalized URL.
 */
export function systemOpen(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const target = normalizeExternalUrl(url)
  const [command, args] = openerFor(platform, target)
  try {
    const child = spawnImpl(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on?.('error', () => {})
    child.unref?.()
  } catch (error) {
    const failure = new Error(`could not open a browser: ${error?.message ?? error}`)
    failure.status = 500
    throw failure
  }
  return target
}
