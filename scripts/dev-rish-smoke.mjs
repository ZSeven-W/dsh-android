/**
 * Smoke for the rish transport. SshPool is mocked: pure cases cover config
 * validation, option forwarding, readOnly classification, error translation
 * and probe parsing. On POSIX hosts the captured commands are also run via
 * /bin/sh against fake id/getprop/rish/input/showargs/screencap shims so the
 * two shell layers, runner forms and identity checks are exercised without a
 * device or network access. No assertions depend on internal command spelling.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { RISH_APPLICATION_ID, RishTransport, parseRishDevices } from '../lib/rish.js'
const DEVICE = Object.freeze({ alias: 'test-phone', model: 'Test Model 1', termuxUid: 10123, runner: 'path' })

function makePool(handler = () => Buffer.from('ok')) {
  const calls = [], streams = []
  const pool = {
    calls, streams, child: {},
    async run(alias, command, options) {
      calls.push({ alias, command, options })
      return typeof handler === 'function' ? handler(alias, command, options) : handler
    },
    stream(alias, command) { streams.push({ alias, command }); return pool.child },
  }
  return pool
}

test('config parsing validates fields, runners, duplicates and undefined', () => {
  assert.deepEqual(parseRishDevices(undefined), [])
  const input = [
    { alias: 'phone', model: 'Example Phone', termuxUid: 10123 },
    { alias: 'pixel_8.1', model: 'Example Phone 2', termuxUid: 10000, runner: 'local' },
    { alias: 'tablet-2', model: 'Tab', termuxUid: 12345, runner: 'script' },
  ]
  const parsed = parseRishDevices(input)
  assert.deepEqual(parsed, input)
  assert.notEqual(parsed[0], input[0])
  input[0].model = 'mutated'
  assert.equal(parsed[0].model, 'Example Phone')
  for (const value of [null, {}, 'phone', [null], [[]]]) assert.throws(() => parseRishDevices(value))
  const base = { alias: 'phone', model: 'Example Phone', termuxUid: 10123 }
  assert.throws(() => parseRishDevices([base, { ...base }]), /duplicate alias/)
  assert.throws(() => parseRishDevices([{ ...base, extra: true }]), /unknown field/)
  for (const alias of ['', '-phone', 'ph one', 'ph;rm', 'ph@host', 'a'.repeat(124), 7])
    assert.throws(() => parseRishDevices([{ ...base, alias }]), /alias/, String(alias))
  for (const model of ['', ' x', 'x ', 'a\nb', 'x'.repeat(257), 7])
    assert.throws(() => parseRishDevices([{ ...base, model }]), /model/, String(model))
  for (const termuxUid of [0, 2000, 9999, -1, 10000.5, NaN, Infinity, 2147483648, '10123'])
    assert.throws(() => parseRishDevices([{ ...base, termuxUid }]), /termuxUid/, String(termuxUid))
  for (const runner of ['bin', 'PATH', '', 1, null])
    assert.throws(() => parseRishDevices([{ ...base, runner }]), /runner/, String(runner))
})

test('run forwards options, keeps binary stdout and classifies readOnly conservatively', async () => {
  assert.equal(RISH_APPLICATION_ID, 'com.termux')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80])
  for (const runner of ['path', 'local', 'script', undefined]) {
    const pool = makePool(() => png)
    const device = { ...DEVICE, runner }
    const returned = await new RishTransport(pool).run(device, ['screencap', '-p'])
    assert.ok(Buffer.isBuffer(returned) && returned.equals(png))
    assert.equal(pool.calls.length, 1)
    assert.equal(pool.calls[0].alias, device.alias)
    assert.equal(pool.calls[0].options.readOnly, true)
    assert.ok(typeof pool.calls[0].options.timeoutMs === 'number' && pool.calls[0].options.timeoutMs > 0)
  }
  const controller = new AbortController()
  const pool = makePool()
  const transport = new RishTransport(pool)
  await transport.run(DEVICE, ['getprop', 'ro.product.model'], { timeoutMs: 1234, maxBuffer: 4096, signal: controller.signal })
  assert.equal(pool.calls[0].options.timeoutMs, 1234)
  assert.equal(pool.calls[0].options.maxBuffer, 4096)
  assert.equal(pool.calls[0].options.signal, controller.signal)
  assert.equal(pool.calls[0].options.readOnly, true)
  for (const timeoutMs of [0, -1, NaN, Infinity]) await assert.rejects(transport.run(DEVICE, ['getprop'], { timeoutMs }), RangeError)
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(transport.run(DEVICE, ['getprop'], { signal: aborted.signal }), { name: 'AbortError' })
  assert.equal(pool.calls.length, 1)
  const cases = [
    [['getprop'], true], [['id', '-u'], true], [['screencap', '-p'], true],
    [['dumpsys', 'window', 'windows'], true], [['pm', 'list', 'packages', '-f'], true],
    [['ls', '-t', '/data/anr/'], true], [['cat', '/proc/version'], true],
    [['pidof', '-s', 'com.example'], true], [['ps', '-A'], true], [['wm', 'size'], true],
    [['settings', 'get', 'system', 'user_rotation'], true], [['ime', 'list', '-s'], true],
    [['logcat', '-b', 'crash', '-d', '-v', 'time'], true],
    [['input', 'tap', '1', '2'], false], [['input', 'text', 'x'], false],
    [['am', 'force-stop', 'com.example'], false], [['settings', 'put', 'system', 'x', '1'], false],
    [['wm', 'dismiss-keyguard'], false], [['monkey', '-p', 'com.example', '1'], false],
    [['pm', 'clear', 'com.example'], false], [['screencap'], false], [['logcat', '-c'], false],
    [['uiautomator', 'dump', '/dev/tty'], false], [['unknown', 'read'], false],
  ]
  for (const [args, expected] of cases) {
    const spy = makePool()
    await new RishTransport(spy).run(DEVICE, args)
    assert.equal(spy.calls[0].options.readOnly, expected, args.join(' '))
  }
})

test('run rejects malformed argv and unaudited compound commands, and validates every request', async () => {
  const pool = makePool()
  const transport = new RishTransport(pool)
  for (const args of [['id -u'], ['id -u; cat /proc/version'], ['$(id)'], ['input text hello'], ['']])
    await assert.rejects(transport.run(DEVICE, args), /compound shell command|must not be empty/, args.join(' '))
  await assert.rejects(transport.run(DEVICE, []), /non-empty argument list/)
  await assert.rejects(transport.run(DEVICE, [42]), /must be strings/)
  await assert.rejects(transport.run(DEVICE, ['echo\0x']), /NUL/)
  const mutated = { ...DEVICE }
  mutated.alias = '-bad'; await assert.rejects(transport.run(mutated, ['getprop']), /alias/)
  mutated.alias = DEVICE.alias; mutated.model = ''; await assert.rejects(transport.run(mutated, ['getprop']), /model/)
  mutated.model = DEVICE.model; mutated.termuxUid = 2000; await assert.rejects(transport.run(mutated, ['getprop']), /termuxUid/)
  mutated.termuxUid = DEVICE.termuxUid; mutated.runner = 'evil'; await assert.rejects(transport.run(mutated, ['getprop']), /runner/)
  assert.equal(pool.calls.length, 0)
})

test('probe parses output format and fails on malformed values or remote checks', async () => {
  const pool = makePool(() => Buffer.from('Test Model 1\n15\n35\n'))
  const transport = new RishTransport(pool)
  assert.deepEqual(await transport.probe(DEVICE), { serial: 'rish:test-phone', model: 'Test Model 1', androidVersion: '15', sdk: 35 })
  assert.equal(pool.calls.length, 1)
  assert.equal(pool.calls[0].alias, DEVICE.alias)
  assert.equal(pool.calls[0].options.readOnly, true)
  assert.ok(pool.calls[0].options.timeoutMs > 0)
  for (const [output, pattern] of [
    ['', /did not report/], ['Test Model 1\n15\n', /did not report/],
    ['Test Model 1\n\n35\n', /did not report/], ['Test Model 1\n15\nx\n', /invalid SDK/],
    ['Test Model 1\n15\n0\n', /invalid SDK/], ['Other\n15\n35\n', /model does not match/],
  ]) await assert.rejects(new RishTransport(makePool(() => Buffer.from(output))).probe(DEVICE), pattern, JSON.stringify(output))
  for (const [exitCode, pattern] of [[70, /Termux UID/], [71, /UID 2000/], [72, /does not match the configured model/]]) {
    const error = Object.assign(new Error('ssh command failed'), { name: 'SshError', kind: 'remote', exitCode })
    await assert.rejects(new RishTransport(makePool(() => { throw error })).run(DEVICE, ['getprop']), pattern)
  }
  const other = Object.assign(new Error('exit 1'), { name: 'SshError', kind: 'remote', exitCode: 1 })
  await assert.rejects(new RishTransport(makePool(() => { throw other })).run(DEVICE, ['getprop']), error => error === other)
  const abort = new Error('aborted'); abort.name = 'AbortError'
  await assert.rejects(new RishTransport(makePool(() => { throw abort })).run(DEVICE, ['getprop']), error => error === abort)
  const remoteFailure = Object.assign(new Error('ssh command failed (exit code 71)'), { name: 'SshError', kind: 'remote', exitCode: 71 })
  await assert.rejects(new RishTransport(makePool(() => { throw remoteFailure })).probe(DEVICE), /UID 2000/)
})

test('stream returns the pool child and validates the device synchronously', () => {
  const pool = makePool(); const sentinel = { pid: 42 }; pool.child = sentinel
  const transport = new RishTransport(pool)
  for (const runner of ['path', 'local', 'script']) {
    assert.equal(transport.stream({ ...DEVICE, runner }), sentinel)
    assert.equal(pool.streams.at(-1).alias, DEVICE.alias)
    assert.ok(pool.streams.at(-1).command.length > 0)
  }
  const before = pool.streams.length
  assert.throws(() => transport.stream({ ...DEVICE, alias: '-bad' }), /alias/)
  assert.throws(() => transport.stream({ ...DEVICE, termuxUid: 0 }), /termuxUid/)
  assert.equal(pool.streams.length, before)
})

// ── simulated POSIX shells with mocked SshPool ──────────────────────────────
const hasTimeout = spawnSync('/bin/sh', ['-c', 'command -v timeout'], { encoding: 'utf8' }).status === 0
const simulate = process.platform === 'linux' && hasTimeout && spawnSync('script', ['--version'], { encoding: 'utf8' }).stdout?.includes('util-linux')
const workspace = simulate ? mkdtempSync(join(tmpdir(), 'dsh-android-rish-smoke-')) : undefined
if (workspace !== undefined) after(() => rmSync(workspace, { recursive: true, force: true }))
let bin = '', home = '', logFile = ''
function put(path, source) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, source); chmodSync(path, 0o755) }
if (workspace !== undefined) {
  bin = join(workspace, 'bin'); home = join(workspace, 'home'); logFile = join(workspace, 'rish.log')
  const rishShim = [
    '#!/bin/sh', 'printf "%s|%s\n" "$0" "${RISH_APPLICATION_ID:-}" >> "$DSH_FAKE_LOG"',
    'if [ "$#" -ne 2 ] || [ "$1" != "-c" ]; then echo "fake rish: bad invocation" >&2; exit 64; fi',
    'DSH_FAKE_UID="${DSH_FAKE_INNER_UID:-2000}" exec /bin/sh -c "$2"', ''
  ].join('\n')
  put(join(bin, 'rish'), rishShim)
  put(join(home, '.local/bin/rish'), rishShim)
  put(join(home, '.local/lib/shizuku-rish/rish'), rishShim)
  put(join(bin, 'id'), '#!/bin/sh\nprintf "%s\\n" "${DSH_FAKE_UID:?}"\n')
  put(join(bin, 'getprop'), [
    '#!/bin/sh', 'case "$1" in',
    '  ro.product.model) printf "%s\\n" "${DSH_FAKE_MODEL:?}" ;;',
    '  ro.build.version.release) printf "%s\\n" "${DSH_FAKE_RELEASE-15}" ;;',
    '  ro.build.version.sdk) printf "%s\\n" "${DSH_FAKE_SDK-35}" ;;',
    '  *) exit 2 ;;', 'esac', ''
  ].join('\n'))
  put(join(bin, 'showargs'), '#!/bin/sh\ni=0\nfor a in "$@"; do printf "%s[%s]\\n" "$i" "$a"; i=$((i+1)); done\n')
  put(join(bin, 'input'), '#!/bin/sh\nfor a in "$@"; do printf "<%s>\\n" "$a"; done\n')
  put(join(bin, 'screencap'), '#!/bin/sh\nif [ "$1" = "-p" ]; then printf PNG; exit 1; else exit 1; fi\n')
}
const shellEnv = { DSH_FAKE_MODEL: DEVICE.model, DSH_FAKE_UID: String(DEVICE.termuxUid), DSH_FAKE_RELEASE: '15', DSH_FAKE_SDK: '35' }
function executorPool(env = shellEnv, timeout = 5_000) {
  const calls = []
  const pool = {
    calls, stdout: '', stderr: '',
    async run(alias, command, options) {
      calls.push({ alias, command, options })
      const result = spawnSync('/bin/sh', ['-c', command], {
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}`, DSH_FAKE_LOG: logFile, ...env },
        encoding: 'utf8', timeout,
      })
      pool.stdout = result.stdout ?? ''; pool.stderr = result.stderr ?? ''
      if (result.error !== undefined) throw result.error
      if (result.status !== 0) {
        const error = new Error(`ssh command failed for alias "${alias}" (exit code ${String(result.status)})`)
        error.name = 'SshError'; error.kind = 'remote'; error.exitCode = result.status
        throw error
      }
      return Buffer.from(result.stdout ?? '', 'utf8')
    },
    stream(alias, command) { calls.push({ alias, command }); return pool },
  }
  return pool
}

test('simulated shell preserves argv across both layers and keeps syntax literal', { skip: !simulate }, async () => {
  const marker = join(workspace, 'injected-marker')
  const pool = executorPool()
  const args = ['showargs', "a'b", 'x y', `$(touch ${marker})`, '`id`', 'a"b', 'semi;colon', 'star*', 'back\\slash', '-n', '$HOME']
  const result = await new RishTransport(pool).run(DEVICE, args)
  assert.equal(result.toString('utf8'), args.slice(1).map((arg, index) => `${index}[${arg}]`).join('\n') + '\n')
  assert.equal(existsSync(marker), false)
  assert.equal(pool.stderr, '')
  assert.match(readFileSync(logFile, 'utf8').trim().split('\n').at(-1), /\|com\.termux$/)
})

test('simulated shell runs all runner forms and restores adb input text escaping', { skip: !simulate }, async () => {
  for (const runner of ['path', 'local', 'script']) {
    const pool = executorPool()
    const result = await new RishTransport(pool).run({ ...DEVICE, runner }, ['showargs', runner])
    assert.equal(result.toString('utf8'), `0[${runner}]\n`)
    const last = readFileSync(logFile, 'utf8').trim().split('\n').at(-1)
    assert.match(last, /\|com\.termux$/)
    if (runner === 'local') assert.ok(last.includes('.local/bin/rish|'))
    if (runner === 'script') assert.ok(last.includes('shizuku-rish/rish|'))
  }
  const marker = join(workspace, 'input-marker')
  const text = `a b&c 'q' "d" \\ slash;$(touch ${marker})`
  const escaped = text.replace(/[\\()<>|;&*~"'`$#!{}\[\]]/g, char => `\\${char}`).replace(/ /g, '%s')
  const pool = executorPool()
  const result = await new RishTransport(pool).run(DEVICE, ['input', 'text', escaped])
  assert.equal(result.toString('utf8'), `<text>\n<${text.replace(/ /g, '%s')}>\n`)
  assert.equal(existsSync(marker), false)
})

test('simulated shell enforces identity checks on run, probe and stream', { skip: !simulate }, async () => {
  for (const [env, pattern] of [
    [{ ...shellEnv, DSH_FAKE_UID: '99999' }, /Termux UID/],
    [{ ...shellEnv, DSH_FAKE_INNER_UID: '0' }, /UID 2000/],
    [{ ...shellEnv, DSH_FAKE_MODEL: 'Other' }, /does not match the configured model/],
  ]) {
    const pool = executorPool(env)
    await assert.rejects(new RishTransport(pool).run(DEVICE, ['showargs', 'must-not-run']), pattern)
    // PTY errors share stdout; a rejected call must discard them, not expose a result.
    assert.doesNotMatch(pool.stdout + pool.stderr, /must-not-run/)
    assert.match(pool.stdout + pool.stderr, /dsh-android:/)
  }
  const probePool = executorPool()
  assert.deepEqual(await new RishTransport(probePool).probe(DEVICE), { serial: 'rish:test-phone', model: 'Test Model 1', androidVersion: '15', sdk: 35 })
  assert.equal(probePool.stderr, '')
  const wrongProbe = executorPool({ ...shellEnv, DSH_FAKE_INNER_UID: '0' })
  await assert.rejects(new RishTransport(wrongProbe).probe(DEVICE), /UID 2000/)
  assert.match(wrongProbe.stdout + wrongProbe.stderr, /UID is not 2000/)
  const streamPool = executorPool()
  const child = new RishTransport(streamPool).stream(DEVICE) === streamPool
  assert.equal(child, true)
  const command = streamPool.calls[0].command
  const ran = spawnSync('/bin/sh', ['-c', command], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}`, DSH_FAKE_LOG: logFile, ...shellEnv },
    encoding: 'utf8', timeout: 5_000,
  })
  assert.equal(ran.stdout, 'PNG')
  assert.notEqual(ran.status, 0)
  const badStream = executorPool({ ...shellEnv, DSH_FAKE_UID: '99999' })
  new RishTransport(badStream).stream(DEVICE)
  const failed = spawnSync('/bin/sh', ['-c', badStream.calls[0].command], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}`, DSH_FAKE_LOG: logFile, ...shellEnv, DSH_FAKE_UID: '99999' },
    encoding: 'utf8', timeout: 5_000,
  })
  assert.equal(failed.stdout, '')
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /dsh-android:/)
})
