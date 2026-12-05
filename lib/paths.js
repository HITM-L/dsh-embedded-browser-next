/**
 * Where the browser tools may read from and write to.
 *
 * A page is untrusted input, and `browser_embedded_upload` attaches a **local
 * file** to it while `browser_embedded_download` decides where bytes land. Left
 * unguarded, a prompt injection in a page could talk the agent into uploading
 * `~/.ssh/id_rsa` (or a credentials store) and then fetching it back out, or
 * overwrite a file anywhere the user can write.
 *
 * The rules here are deliberately narrow and mechanical:
 *
 * - an upload may not name a known credentials folder or a system root;
 * - a download may only land under the plugin's own Downloads folder.
 *
 * They are enforced in the node half, before CDP ever sees the path, so the
 * refusal is the same whether the call came from a tool or a panel route.
 *
 * @module dsh-embedded-browser/paths
 */

import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

/**
 * Directory names that hold credentials or agent state.
 *
 * Matched as a whole path segment at any depth: `…/.ssh/id_rsa` is refused, and
 * so is a project folder that happens to be called `.dsh`.
 */
const PROTECTED_SEGMENTS = ['.ssh', '.dsh', '.gemini', '.gnupg', '.aws', '.kube', '.docker']

/** Roots that belong to the operating system rather than to the human's files. */
function systemRoots() {
  const candidates = [
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
  ]
  return candidates
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => resolve(value).toLowerCase())
}

/** The one directory downloads may use. */
export function downloadRoot() {
  return join(homedir(), 'Downloads', 'dsh-embedded-browser')
}

function absolute(value) {
  return resolve(String(value)).toLowerCase()
}

/**
 * Why this path may not be uploaded, or `undefined` when it is fine.
 *
 * @param path - the path a caller asked to attach to a file input.
 */
export function uploadRefusal(path) {
  if (typeof path !== 'string' || path.trim() === '') return 'the path is empty'
  const resolved = absolute(path)
  const segments = resolved.split(/[\\/]+/)
  for (const name of PROTECTED_SEGMENTS) {
    if (segments.includes(name)) return `${name} holds credentials or agent state, not page input`
  }
  for (const root of systemRoots()) {
    if (resolved === root || resolved.startsWith(`${root}${sep}`) || resolved.startsWith(`${root}/`)) {
      return 'it lives in an operating-system directory'
    }
  }
  return undefined
}

/**
 * Resolve an upload path, refusing the protected ones.
 *
 * @param path - the path a caller asked to attach to a file input.
 * @returns the absolute path to give CDP.
 */
export function assertUploadAllowed(path) {
  const reason = uploadRefusal(path)
  if (reason !== undefined) throw new Error(`refusing to upload ${path}: ${reason}`)
  return resolve(String(path))
}

/**
 * Resolve a download directory, refusing everything outside the default one.
 *
 * Omitting the value keeps the documented default; naming a directory that is
 * not below it is an error rather than a silent clamp, because a tool call that
 * writes somewhere else must not look like it succeeded.
 *
 * @param path - the `downloadPath` a caller passed, if any.
 * @returns the directory to hand to `Browser.setDownloadBehavior`.
 */
export function assertDownloadDir(path) {
  const root = resolve(downloadRoot())
  if (path === undefined || path === null || String(path).trim() === '') return root
  const abs = resolve(String(path))
  const rootKey = root.toLowerCase()
  const absKey = abs.toLowerCase()
  if (absKey !== rootKey && absKey.startsWith(`${rootKey}${sep}`) === false) {
    throw new Error(`refusing to download to ${abs}: downloads stay under ${root} (omit downloadPath to use it)`)
  }
  return abs
}
