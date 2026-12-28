/** Smoke for lib/ssh-pool.js with a mocked ssh on PATH. Build first (pnpm run build). */
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStepReporter } from './_smoke-harness.mjs'
const { step, finish } = createStepReporter()
let SshPool, SshError
try { ({ SshPool, SshError } = await import(pathToFileURL(join(dirname(fileURLToPath(new URL('.', import.meta.url))), 'lib', 'ssh-pool.js')).href)) } catch (error) { console.error('FAIL ssh-pool smoke: build lib/ssh-pool.js first (' + error.message + ')'); process.exit(1) }
// Fake ssh: rules come from FAKE_SSH_BEHAVIOR (keyed by remote command, optional sequence);
// calls are logged as JSONL. createMaster detaches a keeper, writes <ControlPath>.pid and a
// marker at ControlPath; "ssh -O exit" kills it. Role is "client" when the marker exists
// at start (reuse), "master" otherwise. Nothing here talks to a real host or network.
const FAKE_SSH = [
  '#!/usr/bin/env node', "'use strict'",
  "const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),{spawn}=require('node:child_process')",
  'const argv=process.argv.slice(2),logPath=process.env.FAKE_SSH_LOG,bp=process.env.FAKE_SSH_BEHAVIOR,sd=process.env.FAKE_SSH_STATE_DIR',
  'const log=e=>{if(logPath)fs.appendFileSync(logPath,JSON.stringify(e)+"\\n")}',
  "const sep=argv.indexOf('--'),tail=sep>=0?argv.slice(sep+1):argv,alias=tail[0]||'',command=tail[1]",
  'let cp=null,op=null;for(let i=0;i<argv.length;i++){if(argv[i].startsWith("ControlPath="))cp=argv[i].slice(12);if(argv[i]==="-O"&&op===null)op=argv[i+1]||""}',
  'if(op!==null){let killedPid=null;if(op==="exit"&&cp){try{const pid=Number(fs.readFileSync(cp+".pid","utf8"));process.kill(pid,"SIGTERM");killedPid=pid}catch{}try{fs.unlinkSync(cp+".pid")}catch{}try{fs.unlinkSync(cp)}catch{}}log({kind:"control",op,controlPath:cp,alias,argv,killedPid});process.exit(0)}',
  'const startedAt=Date.now(),role=cp&&fs.existsSync(cp)?"client":"master";log({kind:"start",pid:process.pid,role,alias,command,argv,controlPath:cp,startedAt})',
  'let b={};try{b=JSON.parse(fs.readFileSync(bp,"utf8"))}catch{}',
  'const rules=b.rules||{},rule=Object.prototype.hasOwnProperty.call(rules,command)?rules[command]:(b.default||{stdout:"ok\\n"}),steps=Array.isArray(rule.sequence)?rule.sequence:[rule]',
  'let si=0;if(Array.isArray(rule.sequence)&&sd){const p=path.join(sd,crypto.createHash("sha1").update(String(command)).digest("hex").slice(0,16));let n=0;try{n=Number(fs.readFileSync(p,"utf8"))||0}catch{}si=Math.min(n,steps.length-1);fs.writeFileSync(p,String(n+1))}',
  'const s=steps[si]||{},exitCode=typeof s.exit==="number"?s.exit:0;let masterPid=null',
  'if(s.createMaster&&cp&&!fs.existsSync(cp)){const m=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{detached:true,stdio:"ignore"});m.unref();masterPid=m.pid;fs.writeFileSync(cp+".pid",String(m.pid));fs.writeFileSync(cp,"master")}',
  'const finish=()=>{if(s.stdoutB64)process.stdout.write(Buffer.from(s.stdoutB64,"base64"));if(typeof s.stdout==="string")process.stdout.write(s.stdout);if(typeof s.stderr==="string")process.stderr.write(s.stderr);log({kind:"end",role,alias,command,argv,controlPath:cp,startedAt,endedAt:Date.now(),exit:exitCode,masterPid});process.exitCode=exitCode}',
  'if(s.delayMs>0)setTimeout(finish,s.delayMs);else finish()',
  '',
].join('\n') + '\n'
if (process.platform === 'win32') { console.log('SKIP Unix OpenSSH fixture on Windows'); process.exit(0) }
const workDir = mkdtempSync(join(tmpdir(), 'dsha-pool-smoke-'))
const binDir = join(workDir, 'bin'), logPath = join(workDir, 'log.jsonl'), behaviorPath = join(workDir, 'behavior.json'), stateDir = join(workDir, 'counters')
mkdirSync(binDir); mkdirSync(stateDir); writeFileSync(join(binDir, 'ssh'), FAKE_SSH); chmodSync(join(binDir, 'ssh'), 0o755); writeFileSync(behaviorPath, JSON.stringify({ rules: {} }))
const ENV = ['PATH', 'FAKE_SSH_LOG', 'FAKE_SSH_BEHAVIOR', 'FAKE_SSH_STATE_DIR'], saved = Object.fromEntries(ENV.map(key => [key, process.env[key]]))
process.env.PATH = binDir + delimiter + (saved.PATH || ''); process.env.FAKE_SSH_LOG = logPath; process.env.FAKE_SSH_BEHAVIOR = behaviorPath; process.env.FAKE_SSH_STATE_DIR = stateDir
const pools = [], newPool = () => { const pool = new SshPool(); pools.push(pool); return pool }, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), DEADLINE = Symbol('deadline')
const settle = (promise, ms) => new Promise(resolve => { const timer = setTimeout(() => resolve(DEADLINE), ms); promise.then(value => { clearTimeout(timer); resolve({ ok: true, value }) }, error => { clearTimeout(timer); resolve({ ok: false, error }) }) })
const waitFor = async (fn, ms = 2000) => { const started = Date.now(); while (Date.now() - started < ms) { if (fn()) return true; await sleep(10) } return false }
const rejection = promise => promise.then(() => null, error => error), syncError = fn => { try { fn(); return null } catch (error) { return error } }
const readLog = () => existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [], resetLog = () => writeFileSync(logPath, ''), setRules = (rules, fallback) => writeFileSync(behaviorPath, JSON.stringify({ default: fallback || { stdout: 'ok\n' }, rules }))
const starts = command => readLog().filter(entry => entry.kind === 'start' && entry.command === command), ends = command => readLog().filter(entry => entry.kind === 'end' && entry.command === command), lastEnd = command => ends(command).at(-1), controls = () => readLog().filter(entry => entry.kind === 'control')
const opt = (argv, key) => { const hit = argv.find(arg => arg.startsWith(key + '=')); return hit ? hit.slice(key.length + 1) : undefined }, pidAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const sanitized = (error, secrets) => { const text = String(error && error.message) + ' ' + JSON.stringify(error); for (const secret of secrets) assert.ok(!text.includes(secret), 'error exposed payload: ' + secret) }
const check = async (name, fn) => { try { const detail = await fn(); step(name, true, typeof detail === 'string' ? detail : '') } catch (error) { step(name, false, String(error && error.message || error).slice(0, 300)) } }
try {
  await check('validation rejects bad input before spawning ssh', async () => {
    resetLog(); const pool = newPool()
    const bad = async (fn, type) => { const error = await rejection(fn()); assert.ok(error instanceof type, 'expected ' + type.name + ' got ' + (error && error.name)) }
    for (const fn of [() => pool.run('', 'true'), () => pool.run('-bad', 'true'), () => pool.run('bad alias', 'true'), () => pool.run('host', ''), () => pool.run('host', 'bad\u0000cmd')]) await bad(fn, TypeError)
    for (const fn of [() => pool.run('host', 'true', { timeoutMs: 0 }), () => pool.run('host', 'true', { maxBuffer: 0 })]) await bad(fn, RangeError)
    const early = syncError(() => pool.stream('host', 'true')); assert.ok(early instanceof SshError); assert.equal(early.kind, 'notConnected')
    assert.equal(syncError(() => pool.stream('', 'true')) instanceof TypeError, true); assert.equal(readLog().length, 0); await pool.dispose()
  })
  await check('run uses hardened, bounded, private-mux arguments', async () => {
    resetLog(); setRules({}); const pool = newPool(); const alias = 'smoke-hardening'
    assert.equal((await pool.run(alias, 'echo one')).toString('utf8'), 'ok\n')
    const all = readLog().filter(entry => entry.kind === 'end'); assert.equal(all.length, 1); const { argv } = all[0]
    for (const flag of ['-T', '-x', '-a']) assert.ok(argv.includes(flag), 'missing ' + flag)
    for (const flag of ['-A', '-X', '-Y', '-L', '-R', '-D', '-W', '-f', '-N', '-c']) assert.ok(!argv.includes(flag), 'unexpected ' + flag)
    for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'PubkeyAuthentication=yes', 'PreferredAuthentications=publickey', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'IdentityAgent=none', 'IdentitiesOnly=yes', 'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no']) assert.ok(argv.includes(option), 'missing option ' + option)
    assert.equal(opt(argv, 'ControlMaster'), 'auto'); const persist = opt(argv, 'ControlPersist'); assert.match(persist ?? '', /^[0-9]+$/); assert.ok(Number(persist) > 0 && Number(persist) <= 600)
    const connect = opt(argv, 'ConnectTimeout'); assert.match(connect ?? '', /^[0-9]+$/); assert.ok(Number(connect) > 0 && Number(connect) <= 30)
    for (const key of ['ServerAliveInterval', 'ServerAliveCountMax']) { const value = opt(argv, key); assert.match(value ?? '', /^[0-9]+$/); assert.ok(Number(value) > 0) }
    const socket = opt(argv, 'ControlPath'); assert.ok(socket && existsSync(dirname(socket))); assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700); assert.ok(basename(dirname(socket)).startsWith('dsha-')); assert.ok(Buffer.byteLength(socket) < 100)
    assert.deepEqual(argv.slice(argv.indexOf('--') + 1), [alias, 'echo one']); await pool.dispose()
  })
  await check('remote command stays one argv element (no local shell)', async () => {
    resetLog(); setRules({}); const pool = newPool(); const marker = join(workDir, 'shell-marker')
    const command = 'printf "%s" "$HOME"; touch ' + marker + '; echo "$(id)"'
    assert.equal((await pool.run('smoke-quote', command)).toString('utf8'), 'ok\n')
    const entry = lastEnd(command); assert.ok(entry); assert.deepEqual(entry.argv.slice(entry.argv.indexOf('--') + 1), ['smoke-quote', command]); assert.equal(existsSync(marker), false); await pool.dispose()
  })
  await check('concurrent runs establish one master and reuse it', async () => {
    resetLog(); const alias = 'smoke-concurrent'
    setRules({ 'mux-1': { stdout: 'one', delayMs: 100, createMaster: true }, 'mux-2': { stdout: 'two', delayMs: 15 }, 'mux-3': { stdout: 'three', delayMs: 15 }, 'mux-4': { stdout: 'four', delayMs: 15 } })
    const pool = newPool(); const commands = ['mux-1', 'mux-2', 'mux-3', 'mux-4']
    assert.deepEqual((await Promise.all(commands.map(command => pool.run(alias, command)))).map(buffer => buffer.toString('utf8')), ['one', 'two', 'three', 'four'])
    const all = readLog().filter(entry => entry.kind === 'end'); assert.equal(all.length, 4); assert.equal(all.filter(entry => entry.role === 'master').length, 1); assert.equal(all.filter(entry => entry.role === 'client').length, 3)
    assert.equal(new Set(all.map(entry => opt(entry.argv, 'ControlPath'))).size, 1)
    const master = all.find(entry => entry.role === 'master'); assert.equal(opt(master.argv, 'ControlMaster'), 'auto')
    for (const client of all.filter(entry => entry.role === 'client')) assert.ok(client.startedAt >= master.endedAt, 'client waited for master'); await pool.dispose()
  })
  await check('aliases and pools get distinct sockets and private temp dirs', async () => {
    resetLog(); setRules({}); const first = newPool(); const second = newPool()
    await first.run('smoke-alias-a1', 'a1'); await first.run('smoke-alias-a2', 'a2'); await second.run('smoke-alias-b1', 'b1')
    const all = readLog().filter(entry => entry.kind === 'end'); const p = command => opt(all.find(entry => entry.command === command).argv, 'ControlPath')
    const p1 = p('a1'); const p2 = p('a2'); const p3 = p('b1'); assert.notEqual(p1, p2); assert.equal(dirname(p1), dirname(p2)); assert.notEqual(dirname(p1), dirname(p3))
    assert.equal(statSync(dirname(p1)).mode & 0o777, 0o700); assert.equal(statSync(dirname(p3)).mode & 0o777, 0o700)
    await first.dispose(); await second.dispose(); assert.equal(existsSync(dirname(p1)), false); assert.equal(existsSync(dirname(p3)), false)
  })
  await check('stdout bytes are returned as an unchanged Buffer', async () => {
    resetLog(); const expected = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 10, 13, 0]); setRules({ 'binary-cmd': { stdoutB64: expected.toString('base64') } })
    const pool = newPool(); const out = await pool.run('smoke-binary', 'binary-cmd'); assert.ok(Buffer.isBuffer(out)); assert.deepEqual(out, expected); await pool.dispose()
  })
  await check('stream uses a separately disposable connection after a successful probe', async () => {
    resetLog(); const alias = 'smoke-stream'; setRules({ 'probe-cmd': { stdout: 'ready', createMaster: true }, 'rish-stream': { stdout: 'line-1\nline-2\n', delayMs: 20 } })
    const pool = newPool(); const early = syncError(() => pool.stream(alias, 'rish-stream')); assert.ok(early instanceof SshError); assert.equal(early.kind, 'notConnected'); assert.equal(readLog().length, 0)
    assert.equal((await pool.run(alias, 'probe-cmd')).toString('utf8'), 'ready')
    const child = pool.stream(alias, 'rish-stream'); assert.ok(child.stdout); const chunks = []; child.stdout.on('data', chunk => chunks.push(chunk))
    const closed = new Promise(resolve => { child.on('close', (code, signal) => resolve({ code, signal })); child.on('error', error => resolve({ error })) })
    const outcome = await settle(closed, 3000); assert.notEqual(outcome, DEADLINE); assert.equal(outcome.ok, true); assert.equal(outcome.value.code, 0); assert.equal(Buffer.concat(chunks).toString('utf8'), 'line-1\nline-2\n')
    const pe = lastEnd('probe-cmd'); const se = lastEnd('rish-stream'); assert.ok(pe && se); assert.equal(starts('probe-cmd').length, 1)
    assert.equal(opt(se.argv, 'ControlMaster'), 'no'); assert.equal(opt(se.argv, 'ControlPath'), 'none'); assert.deepEqual(se.argv.slice(se.argv.indexOf('--') + 1), [alias, 'rish-stream']); await pool.dispose()
    resetLog(); const failedAlias = 'smoke-failed-probe'; setRules({ 'failed-probe': { stderr: 'ssh: connect to host example port 22: Connection refused\n', exit: 255 } }); const second = newPool()
    const probeError = await rejection(second.run(failedAlias, 'failed-probe')); assert.ok(probeError instanceof SshError); assert.equal(probeError.kind, 'transport')
    const streamError = syncError(() => second.stream(failedAlias, 'rish')); assert.ok(streamError instanceof SshError); assert.equal(streamError.kind, 'notConnected'); await second.dispose()
  })
  await check('readOnly retries a transient failure once; actions and permanent errors are never replayed', async () => {
    resetLog(); const alias = 'smoke-retry'; const transient = { stderr: 'Connection reset by peer\n', exit: 255 }
    setRules({ 'ro-flaky': { sequence: [transient, { stdout: 'recovered' }] }, 'action-default': { sequence: [transient, { stdout: 'no' }] }, 'action-false': { sequence: [transient, { stdout: 'no' }] }, 'ro-twice': { sequence: [transient, transient] }, 'ro-auth': { stderr: 'Permission denied (publickey).\n', exit: 255 }, 'ro-remote': { stdout: 'partial', stderr: 'boom', exit: 42 } })
    const pool = newPool()
    assert.equal((await pool.run(alias, 'ro-flaky', { readOnly: true })).toString('utf8'), 'recovered'); const ro = ends('ro-flaky'); assert.equal(ro.length, 2); assert.deepEqual(ro[0].argv, ro[1].argv)
    const e1 = await rejection(pool.run(alias, 'action-default')); assert.ok(e1 instanceof SshError); assert.equal(e1.kind, 'transport'); assert.equal(ends('action-default').length, 1)
    const e2 = await rejection(pool.run(alias, 'action-false', { readOnly: false })); assert.ok(e2 instanceof SshError); assert.equal(e2.kind, 'transport'); assert.equal(ends('action-false').length, 1)
    const e3 = await rejection(pool.run(alias, 'ro-twice', { readOnly: true })); assert.ok(e3 instanceof SshError); assert.equal(e3.kind, 'transport'); assert.equal(ends('ro-twice').length, 2)
    const e4 = await rejection(pool.run(alias, 'ro-auth', { readOnly: true })); assert.ok(e4 instanceof SshError); assert.equal(e4.kind, 'transport'); assert.equal(ends('ro-auth').length, 1)
    const e5 = await rejection(pool.run(alias, 'ro-remote', { readOnly: true })); assert.ok(e5 instanceof SshError); assert.equal(e5.kind, 'remote'); assert.equal(ends('ro-remote').length, 1); await pool.dispose()
  })
  await check('errors hide payload; timeout and maxBuffer are bounded', async () => {
    resetLog(); const alias = 'smoke-bounds'; const secret = 'echo CMD_SECRET_9182'; const hang = 'hang SECRET_TIMEOUT_CMD'; const big = 'big SECRET_BIG_CMD'
    setRules({ [secret]: { stdout: 'STDOUT_SECRET_9182', stderr: 'STDERR_SECRET_9182 Connection reset by peer\n', exit: 255 }, [hang]: { delayMs: 2000, stdout: 'SECRET_TIMEOUT_OUT' }, [big]: { stdout: 'BIG_SECRET_'.repeat(500) }, 'exact-limit': { stdout: 'y'.repeat(256) }, 'after-timeout': { stdout: 'usable' } })
    const pool = newPool(); const leak = await rejection(pool.run(alias, secret)); assert.ok(leak instanceof SshError); assert.equal(leak.kind, 'transport'); sanitized(leak, ['CMD_SECRET_9182', 'STDOUT_SECRET_9182', 'STDERR_SECRET_9182'])
    const started = Date.now(); const timeout = await rejection(pool.run(alias, hang, { timeoutMs: 350 })); assert.ok(timeout instanceof SshError); assert.equal(timeout.kind, 'timeout'); assert.ok(Date.now() - started < 1200)
    sanitized(timeout, ['SECRET_TIMEOUT', 'SECRET_BIG', 'SECRET_9182']); const hangStart = starts(hang)[0]; assert.ok(hangStart, 'hanging ssh spawned'); assert.ok(await waitFor(() => !pidAlive(hangStart.pid), 1500), 'timed-out ssh was killed')
    assert.equal((await pool.run(alias, 'after-timeout')).toString('utf8'), 'usable')
    const buffer = await rejection(pool.run(alias, big, { maxBuffer: 256 })); assert.ok(buffer instanceof SshError); assert.equal(buffer.kind, 'maxBuffer'); sanitized(buffer, ['SECRET_BIG', 'BIG_SECRET']); assert.equal(starts(big).length, 1)
    const exact = await pool.run(alias, 'exact-limit', { maxBuffer: 256 }); assert.equal(exact.length, 256); assert.equal(exact.toString('utf8'), 'y'.repeat(256)); await pool.dispose()
  })
  await check('AbortSignal cancels active runs and gate waits without replay', async () => {
    resetLog(); const alias = 'smoke-abort'; setRules({ 'abort-hang': { delayMs: 2000, stdout: 'SECRET_ABORT_OUT' } }); const pool = newPool()
    const controller = new AbortController(); const pending = pool.run(alias, 'abort-hang', { signal: controller.signal, timeoutMs: 5000, readOnly: true })
    assert.ok(await waitFor(() => starts('abort-hang').length === 1)); const abortStart = starts('abort-hang')[0]; controller.abort(); const error = await rejection(pending); assert.ok(error instanceof SshError); assert.equal(error.kind, 'aborted'); sanitized(error, ['SECRET_ABORT', 'abort-hang'])
    assert.equal(starts('abort-hang').length, 1); assert.ok(await waitFor(() => !pidAlive(abortStart.pid), 1000), 'aborted ssh was killed')
    const preCtl = new AbortController(); preCtl.abort(); const pre = await rejection(pool.run(alias, 'never-spawned', { signal: preCtl.signal })); assert.ok(pre instanceof SshError); assert.equal(pre.kind, 'aborted'); assert.equal(starts('never-spawned').length, 0)
    resetLog(); setRules({ 'gate-leader': { delayMs: 250, stdout: 'leader-done', createMaster: true }, 'gate-follower': { stdout: 'no' } })
    const leader = pool.run(alias, 'gate-leader'); assert.ok(await waitFor(() => starts('gate-leader').length === 1)); const gateCtl = new AbortController(); const follower = pool.run(alias, 'gate-follower', { signal: gateCtl.signal, timeoutMs: 5000 })
    await sleep(30); gateCtl.abort(); const followerError = await rejection(follower); assert.ok(followerError instanceof SshError); assert.equal(followerError.kind, 'aborted'); assert.equal(starts('gate-follower').length, 0)
    assert.equal((await leader).toString('utf8'), 'leader-done'); await pool.dispose()
  })
  await check('dispose stops the master, removes its dir, is idempotent, and blocks use', async () => {
    resetLog(); const alias = 'smoke-dispose'; setRules({ 'master-up': { stdout: 'up', createMaster: true } }); const pool = newPool()
    assert.equal((await pool.run(alias, 'master-up')).toString('utf8'), 'up'); const socket = opt(lastEnd('master-up').argv, 'ControlPath'); const dir = dirname(socket); const pid = Number(readFileSync(socket + '.pid', 'utf8')); assert.ok(pid > 0); assert.equal(pidAlive(pid), true)
    await pool.dispose(); const exits = controls(); assert.equal(exits.length, 1); assert.equal(exits[0].op, 'exit'); assert.equal(exits[0].controlPath, socket); assert.equal(exits[0].alias, alias)
    assert.ok(await waitFor(() => !pidAlive(pid))); assert.equal(existsSync(dir), false); await pool.dispose(); assert.equal(controls().length, 1)
    const runAfter = await rejection(pool.run(alias, 'after-dispose')); assert.ok(runAfter instanceof SshError); assert.equal(runAfter.kind, 'disposed'); const streamAfter = syncError(() => pool.stream(alias, 'rish')); assert.ok(streamAfter instanceof SshError); assert.equal(streamAfter.kind, 'disposed'); assert.equal(starts('after-dispose').length, 0)
  })
  await check('dispose terminates active runs and streams and stops the master', async () => {
    resetLog(); const alias = 'smoke-dispose-active'; setRules({ 'active-master': { stdout: 'up', createMaster: true }, 'active-run': { delayMs: 5000, stdout: 'late' }, 'active-stream': { delayMs: 5000, stdout: 'late' } }); const pool = newPool()
    await pool.run(alias, 'active-master'); const socket = opt(lastEnd('active-master').argv, 'ControlPath'); const dir = dirname(socket); const pid = Number(readFileSync(socket + '.pid', 'utf8'))
    const pendingRun = settle(pool.run(alias, 'active-run'), 4000); const stream = pool.stream(alias, 'active-stream')
    const streamSettled = new Promise(resolve => { stream.on('close', (code, signal) => resolve({ code, signal })); stream.on('error', error => resolve({ error })) })
    assert.ok(await waitFor(() => starts('active-run').length === 1 && starts('active-stream').length === 1))
    const disposed = await settle(pool.dispose(), 4000); assert.notEqual(disposed, DEADLINE); const runResult = await pendingRun; assert.notEqual(runResult, DEADLINE); assert.equal(runResult.ok, false); assert.ok(runResult.error instanceof SshError)
    const streamResult = await settle(streamSettled, 2000); assert.notEqual(streamResult, DEADLINE); assert.equal(existsSync(dir), false); assert.ok(controls().some(entry => entry.op === 'exit' && entry.controlPath === socket)); assert.ok(await waitFor(() => !pidAlive(pid)))
  })
  await check('a waiting follower runs once as the new leader after the leader fails', async () => {
    resetLog(); const alias = 'smoke-leader-fail'; setRules({ 'lead-fail': { stderr: 'Connection reset by peer\n', exit: 255 }, 'follow-after': { stdout: 'follower-ok', createMaster: true } }); const pool = newPool()
    const [leaderError, followerOut] = await Promise.all([rejection(pool.run(alias, 'lead-fail')), pool.run(alias, 'follow-after')])
    assert.ok(leaderError instanceof SshError); assert.equal(leaderError.kind, 'transport'); assert.equal(ends('lead-fail').length, 1); assert.equal(followerOut.toString('utf8'), 'follower-ok'); assert.equal(ends('follow-after').length, 1); assert.equal(lastEnd('follow-after').role, 'master'); await pool.dispose()
  })
} finally {
  for (const pool of pools) { try { await pool.dispose() } catch {} }
  for (const key of ENV) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] }
  try { rmSync(workDir, { recursive: true, force: true }) } catch {}
}
finish()
