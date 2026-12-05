/**
 * Writing a download to disk.
 *
 * Both halves need this: the tool layer (the AI asked for a URL) and the panel bridge
 * (a human clicked a download link). The host cancels `will-download` on the sidebar
 * browser's session, so a real browser download never happens — the bytes are fetched
 * inside the page and end up here instead.
 *
 * @module dsh-embedded-browser/downloads
 */

import { mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where downloads land when nobody said otherwise. */
export const DEFAULT_DOWNLOAD_DIR = join(homedir(), 'Downloads', 'dsh-embedded-browser')

/** Anything a file name may not contain on this platform, plus path separators. */
const FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f]+/g

/**
 * Turn a site-supplied name into one that cannot escape the download directory.
 *
 * A `Content-Disposition` filename is attacker-controlled text; `../../.bashrc` or an
 * absolute path must never decide where the write lands.
 */
export function safeFileName(name, fallback) {
  const trimmed = String(name ?? '').replace(FORBIDDEN, '_').trim()
  const base = trimmed === '' || trimmed === '.' || trimmed === '..' ? '' : trimmed
  if (base !== '') return base.slice(0, 120)
  return String(fallback ?? `download-${Date.now()}`).slice(0, 120)
}

/**
 * Name a download when the site did not say.
 *
 * The URL path is the usual source; a query-string endpoint with no extension gets a
 * `.bin`-free name rather than something misleading.
 */
export function nameFromUrl(url, fallback) {
  try {
    const parsed = new URL(String(url))
    const last = parsed.pathname.split('/').filter((part) => part !== '').pop() ?? ''
    const decoded = decodeURIComponent(last)
    if (decoded !== '') return safeFileName(decoded, fallback)
  } catch {
    /* not a URL; fall through */
  }
  return safeFileName('', fallback)
}

/**
 * Write one downloaded payload into the directory.
 *
 * @param options - `name`, `base64` bytes, and an optional directory.
 * @returns the absolute path, the file name used, and the byte count.
 */
export async function saveDownload({ name, base64, dir, url }) {
  const target = typeof dir === 'string' && dir !== '' ? dir : DEFAULT_DOWNLOAD_DIR
  mkdirSync(target, { recursive: true })
  const file = safeFileName(name, url === undefined ? undefined : nameFromUrl(url))
  const data = Buffer.from(String(base64 ?? ''), 'base64')
  const path = join(target, file)
  await writeFile(path, data)
  return { path, name: file, bytes: data.length }
}

/** A directory path is a directory path; this only guards against empty input. */
export function downloadDir(dir) {
  return typeof dir === 'string' && dir !== '' ? dir : DEFAULT_DOWNLOAD_DIR
}
