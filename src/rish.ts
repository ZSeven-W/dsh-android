/**
 * rish transport for explicitly configured remote Android devices.
 *
 * A remote device is reached over an existing OpenSSH config alias owned by
 * SshPool. Every one-shot command and the long-lived capture stream run a
 * constrained rish invocation: the SSH login UID must match the configured
 * Termux UID, and the inner shell must be UID 2000 on the configured model
 * before the requested command or capture loop starts. There is deliberately
 * no generic user-shell endpoint: argv is single-quoted for both the outer
 * SSH shell and the inner rish shell, while only the fixed metadata probe is accepted as a compound command.
 * @module @zseven-w/dsh-android/rish
 */

import type { ChildProcess } from 'node:child_process'
import type { AndroidDeviceDetails } from './adb.js'
import type { SshPool } from './ssh-pool.js'

/** Application id rish uses to identify its Termux caller. */
export const RISH_APPLICATION_ID = 'com.termux'

export interface RishDevice {
  alias: string
  model: string
  termuxUid: number
  runner?: 'path' | 'local' | 'script'
}

type RishRunner = NonNullable<RishDevice['runner']>

const DEFAULT_TIMEOUT_MS = 30_000
/** Delay between screen captures; keeps the clone free of busy-loop capture. */
const STREAM_INTERVAL_SECONDS = '0.25'

// Distinct exit statuses let us explain which remote identity check failed
// without putting remote stderr or command text into sanitized SshError text.
const EXIT_OUTER_UID = 70
const EXIT_INNER_UID = 71
const EXIT_MODEL = 72

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,122}$/
const RUNNERS: readonly RishRunner[] = ['path', 'local', 'script']

// Fixed metadata command: no interpolation or full system property dump.
const PROBE = `printf '%s\\n' "$(getprop ro.product.model)" "$(getprop ro.build.version.release)" "$(getprop ro.build.version.sdk)"`
const SIMPLE_TOKEN_PATTERN = /^[A-Za-z0-9_@%+=,./:-]+$/

function validateAlias(alias: unknown, where: string): string {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) {
    throw new TypeError(`${where}: alias must be 1-123 letters, digits, '.', '_' or '-' (starting with a letter or digit)`)
  }
  return alias
}

function validateModel(model: unknown, where: string): string {
  if (typeof model !== 'string' || model.length === 0 || model.length > 256
      || model.trim() !== model || /[\u0000-\u001f\u007f]/.test(model)) {
    throw new TypeError(`${where}: model must be a non-empty single-line getprop model string without surrounding whitespace`)
  }
  return model
}

function validateTermuxUid(uid: unknown, where: string): number {
  if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid < 10_000 || uid > 2_147_483_647) {
    throw new TypeError(`${where}: termuxUid must be an Android application UID (an integer of at least 10000)`)
  }
  return uid
}

function validateRunner(runner: unknown, where: string): RishRunner | undefined {
  if (runner === undefined) return undefined
  if (typeof runner !== 'string' || !(RUNNERS as readonly string[]).includes(runner)) {
    throw new TypeError(`${where}: runner must be one of ${RUNNERS.join(', ')}`)
  }
  return runner as RishRunner
}

/** Validate a device value and return a fresh copy (never trust a mutated object). */
function validateDevice(value: unknown, where: string): RishDevice {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${where}: expected an object`)
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!['alias', 'model', 'termuxUid', 'runner'].includes(key)) {
      throw new TypeError(`${where}: unknown field '${key}'`)
    }
  }
  const alias = validateAlias(record.alias, where)
  const model = validateModel(record.model, where)
  const termuxUid = validateTermuxUid(record.termuxUid, where)
  const runner = validateRunner(record.runner, where)
  return { alias, model, termuxUid, ...(runner === undefined ? {} : { runner }) }
}

/**
 * Parse the `rishDevices` plugin configuration. `undefined` means no remote
 * devices; every present entry is validated strictly and duplicate aliases
 * are rejected so a serial (`rish:<alias>`) can never be ambiguous.
 */
export function parseRishDevices(value: unknown): RishDevice[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError('dsh-android: rishDevices must be an array')
  const seen = new Set<string>()
  return value.map((entry, index) => {
    const device = validateDevice(entry, `rishDevices[${index}]`)
    if (seen.has(device.alias)) {
      throw new Error(`dsh-android: rishDevices[${index}]: duplicate alias`)
    }
    seen.add(device.alias)
    return device
  })
}

function runnerInvocation(runner: RishRunner): string {
  switch (runner) {
    case 'path':
      return 'rish'
    case 'local':
      return '"$HOME/.local/bin/rish"'
    case 'script':
      return 'sh "$HOME/.local/lib/shizuku-rish/rish"'
  }
}

/** POSIX single-quote one string for one shell layer. */
function shellQuote(value: string): string {
  if (value.includes('\0')) throw new TypeError('dsh-android: rish command must not contain NUL bytes')
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Undo the backslash escaping escapeInputText() added for the adb device shell. */
function unescapeAdbShellWord(value: string): string {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!
    if (char === '\\' && index + 1 < value.length) {
      index += 1
      out += value[index]
    } else {
      out += char
    }
  }
  return out
}

function isReadOnlyArgv(args: readonly string[]): boolean {
  const [command, ...rest] = args
  switch (command) {
    case 'getprop':
      return true
    case 'id':
      return rest.length === 1 && rest[0] === '-u'
    case 'screencap':
      return rest.length === 1 && rest[0] === '-p'
    case 'dumpsys':
      return rest.length >= 1 && ['window', 'activity', 'meminfo', 'package'].includes(rest[0]!)
    case 'pm':
      return rest[0] === 'list'
    case 'ls':
    case 'cat':
    case 'pidof':
    case 'ps':
      return true
    case 'wm':
      return rest.length === 1 && rest[0] === 'size'
    case 'settings':
      return rest[0] === 'get'
    case 'ime':
      return rest.length === 2 && rest[0] === 'list' && rest[1] === '-s'
    case 'logcat':
      return rest.includes('-d') && !rest.includes('-c') && !rest.includes('-f')
    default:
      return false
  }
}

function planCommand(args: readonly string[]): { inner: string; readOnly: boolean } {
  if (!Array.isArray(args) || args.length === 0) {
    throw new TypeError('dsh-android: rish command requires a non-empty argument list')
  }
  for (const arg of args) {
    if (typeof arg !== 'string') throw new TypeError('dsh-android: rish command arguments must be strings')
    if (arg.includes('\0')) throw new TypeError('dsh-android: rish command arguments must not contain NUL bytes')
  }
  if (args.length === 1) {
    const only = args[0]!
    if (only === '') throw new TypeError('dsh-android: rish command must not be empty')
    if (only === PROBE) return { inner: PROBE, readOnly: true }
    if (!SIMPLE_TOKEN_PATTERN.test(only)) {
      throw new Error('dsh-android: rish refuses an unaudited compound shell command')
    }
  }
  if (args[0] === '') throw new TypeError('dsh-android: rish command name must not be empty')
  // Existing callers pass escapeInputText(text) to `input text` because adb
  // shell consumed one escaping layer. rish quotes argv literally for the
  // inner shell, so restore that word before quoting it there.
  const argv = args[0] === 'input' && args[1] === 'text'
    ? [args[0], args[1], ...args.slice(2).map(unescapeAdbShellWord)]
    : [...args]
  return { inner: argv.map(shellQuote).join(' '), readOnly: isReadOnlyArgv(args) }
}

function outerCheck(termuxUid: number): string {
  return `[ "$(id -u)" = ${shellQuote(String(termuxUid))} ] || { echo "dsh-android: SSH session UID does not match the configured Termux UID" >&2; exit ${EXIT_OUTER_UID}; }`
}

function innerChecks(model: string): string {
  return [
    `[ "$(id -u)" = "2000" ] || { echo "dsh-android: rish inner shell UID is not 2000" >&2; exit ${EXIT_INNER_UID}; }`,
    `[ "$(getprop ro.product.model)" = ${shellQuote(model)} ] || { echo "dsh-android: device model does not match the configured model" >&2; exit ${EXIT_MODEL}; }`,
  ].join('; ')
}

// rish may fan a pipe payload out to stdout and stderr (even mid-PNG).
// Give it one PTY inside Termux instead. Set both PTYs raw: the inner one
// otherwise rewrites LF to CRLF. SSH itself is still non-interactive (-T).
function rishInvocation(device: RishDevice, inner: string, limit = ''): string {
  const payload = `stty raw -echo -opost || exit 76; ${innerChecks(device.model)}; ${inner}`
  const launch = `stty raw -echo || exit 76; exec ${runnerInvocation(device.runner ?? 'path')} -c ${shellQuote(payload)}`
  return `${outerCheck(device.termuxUid)}; export RISH_APPLICATION_ID=${RISH_APPLICATION_ID}; `
    + `${limit}script -qE never -ec ${shellQuote(launch)} /dev/null`
}

function buildOneShotCommand(device: RishDevice, inner: string, timeoutMs: number): string {
  return rishInvocation(device, inner, `timeout -k 2 ${Math.max(1, Math.ceil(timeoutMs / 1000))} `)
}

function buildStreamCommand(device: RishDevice): string {
  return rishInvocation(device, `while :; do screencap -p || exit; sleep ${STREAM_INTERVAL_SECONDS}; done`)
}

function translatePoolError(error: unknown, alias: string): unknown {
  if (!(error instanceof Error) || error.name === 'AbortError') return error
  const kind = (error as { kind?: unknown }).kind
  const exitCode = (error as { exitCode?: unknown }).exitCode
  if (kind !== 'remote' || typeof exitCode !== 'number') return error
  const messages: Record<number, string> = {
    76: 'dsh-android: raw PTY setup failed; check stty in Termux and Android',
    127: 'dsh-android: check Termux script (util-linux), timeout and the configured rish runner',
    [EXIT_OUTER_UID]: `dsh-android: SSH session for rish:${alias} is not the configured Termux UID`,
    [EXIT_INNER_UID]: `dsh-android: rish inner shell on rish:${alias} is not UID 2000; check the Shizuku authorization`,
    [EXIT_MODEL]: `dsh-android: device model reported on rish:${alias} does not match the configured model`,
  }
  const message = messages[exitCode]
  if (message === undefined) return error
  const wrapped = new Error(message, { cause: error })
  wrapped.name = 'RishError'
  return wrapped
}

function timeoutOf(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError('dsh-android: rish timeoutMs must be a positive finite number')
  }
  return value
}

/** Executes constrained commands on a configured rish device over SshPool. */
export class RishTransport {
  constructor(private readonly pool: SshPool) {}

  /** Run one argv command through rish, returning raw stdout bytes. */
  async run(
    device: RishDevice,
    args: readonly string[],
    options: { timeoutMs?: number; maxBuffer?: number; signal?: AbortSignal } = {},
  ): Promise<Buffer> {
    const checked = validateDevice(device, 'dsh-android: rish device')
    const plan = planCommand(args)
    const timeoutMs = timeoutOf(options.timeoutMs)
    if (options.signal?.aborted === true) options.signal.throwIfAborted()
    const command = buildOneShotCommand(checked, plan.inner, timeoutMs)
    try {
      const output = await this.pool.run(checked.alias, command, {
        timeoutMs,
        readOnly: plan.readOnly,
        ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      // Some Android PTYs echo a single ^@ on startup before raw mode.
      return output[0] === 94 && output[1] === 64 ? output.subarray(2) : output
    } catch (error) {
      throw translatePoolError(error, checked.alias)
    }
  }

  /** Spawn the throttled, identity-checked screencap loop as one SSH stream. */
  stream(device: RishDevice): ChildProcess {
    const checked = validateDevice(device, 'dsh-android: rish device')
    return this.pool.stream(checked.alias, buildStreamCommand(checked))
  }

  /** Probe model, Android version and SDK level; throws when any check fails. */
  async probe(device: RishDevice): Promise<AndroidDeviceDetails> {
    const checked = validateDevice(device, 'dsh-android: rish device')
    const output = await this.run(checked, [PROBE], { timeoutMs: 10_000 })
    const [model, release, sdkValue] = output.toString('utf8').trimEnd().split(/\r?\n/)
    if (model === undefined || release === undefined || sdkValue === undefined
        || release === '') {
      throw new Error(`dsh-android: probe of rish:${checked.alias} failed: getprop did not report model, Android version and SDK`)
    }
    if (model !== checked.model) {
      throw new Error(`dsh-android: probe of rish:${checked.alias} failed: device model does not match the configured model`)
    }
    const sdk = Number(sdkValue)
    if (!/^\d+$/.test(sdkValue) || !Number.isSafeInteger(sdk) || sdk <= 0) {
      throw new Error(`dsh-android: probe of rish:${checked.alias} failed: invalid SDK value`)
    }
    return { serial: `rish:${checked.alias}`, model, androidVersion: release, sdk }
  }
}
