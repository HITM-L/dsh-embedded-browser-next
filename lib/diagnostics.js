/**
 * Where the diagnostic logs go.
 *
 * Both halves used to hard-code an absolute path inside the maintainer's own
 * work directory. On any other machine the directory did not exist, the write
 * threw, and the surrounding `try` swallowed it — so every trace silently
 * disappeared and the one feature meant to explain a silent failure was itself
 * silent. The default is now `$DSH_HOME/logs` (falling back to `~/.dsh/logs`),
 * and each file can still be relocated or disabled by its own variable.
 *
 * @module dsh-embedded-browser/lib/diagnostics
 */

import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** `$DSH_HOME` when the host sets it, otherwise the documented default. */
export function homeDir() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/**
 * Resolve one diagnostic file.
 *
 * The directory is created here because nothing else does: `appendFileSync` into
 * a missing directory throws `ENOENT`, every caller swallows it, and the whole
 * diagnostic feature disappears without a trace — the exact failure this module
 * was written to fix, reproduced one level up.
 *
 * @param name - file name inside the log directory.
 * @param envName - variable that relocates the file; the literal `off` disables it.
 * @returns an absolute path, or an empty string when the file is disabled.
 */
export function logFile(name, envName) {
  const override = process.env[envName]
  if (override === 'off') return ''
  if (typeof override === 'string' && override !== '') return override
  const dir = path.join(homeDir(), 'logs')
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* a later write reports the failure where it matters */
  }
  return path.join(dir, name)
}
