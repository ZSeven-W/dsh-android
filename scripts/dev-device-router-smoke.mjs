import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import { DeviceRouter } from '../lib/device-router.js'
import { AndroidHostController } from '../lib/android-host.js'
import { createAndroidTools } from '../lib/tools.js'
import { TINY_PNG_B64 } from './_smoke-harness.mjs'

const serial = 'remote:demo'
const noAdb = { source: 'unavailable', available: false }
function fixture() {
  const calls = []
  const remote = {
    serial, model: 'demo',
    async probe() { calls.push('probe'); return { serial, sdk: 35 } },
    async run(args) {
      calls.push(args)
      if (args[0] === 'screencap') return Buffer.from(TINY_PNG_B64, 'base64')
      return Buffer.from('Physical size: 1080x1920\r\n')
    },
    frames() {
      return spawn(process.execPath, ['-e', `process.stdout.write(Buffer.from('${TINY_PNG_B64}', 'base64')); setInterval(()=>{},1000)`])
    },
  }
  const offline = { ...remote, serial: 'remote:offline', async probe() { throw new Error('offline') } }
  const router = new DeviceRouter([remote, offline], noAdb)
  return { router, remote, calls, host: new AndroidHostController(router) }
}

test('native tool surface works without adb, including streaming; no implicit remote or native fallback', async () => {
  const { host, router, calls } = fixture()
  try {
    const tools = createAndroidTools(host)
    const result = await tools.androidDevices.execute({})
    assert.deepEqual(result.online, [serial])
    assert.equal(result.devices[0].sdk, 35)
    assert.equal(result.devices[1].state, 'offline')
    await assert.rejects(host.resolveTarget(), /explicit/)
    await assert.rejects(host.resolveTarget('remote:offline'), /offline/)
    await assert.rejects(host.resolveTarget('remote:unknown'), /no connected device/)
    await assert.rejects(router.exec(['install'], { serial }), /native adb/)
    assert.deepEqual(await router.screenSize(serial), { width: 1080, height: 1920 })
    await host.tapPixels(serial, 23, 54)
    assert.deepEqual(calls.at(-1), ['input', 'tap', '23', '54'])
    assert.deepEqual((await host.screenshot(serial)).png, Buffer.from(TINY_PNG_B64, 'base64'))
    assert.equal((await tools.androidBoot.execute({ device: serial })).streaming, true)
    assert.equal(host.streamedSerial, serial)
    assert.equal(calls.filter(c => c === 'probe').length, 1)
  } finally { await host.dispose() }
})

test('probe coalescing, per-device queue, no action replay, cancellation and cache invalidation', async () => {
  const { router, remote, calls } = fixture()
  await Promise.all([router.onlineDevices(serial), router.onlineDevices(serial)])
  assert.deepEqual(calls, ['probe'])
  const gate = Promise.withResolvers()
  remote.run = async args => {
    calls.push(args[0])
    if (args[0] === 'first') await gate.promise
    if (args[0] === 'action') throw new Error('disconnected')
    return Buffer.from('ok')
  }
  const first = router.shell(serial, ['first'])
  const next = router.shell(serial, ['action'])
  const controller = new AbortController()
  const cancelled = router.shell(serial, ['cancelled'], { signal: controller.signal })
  controller.abort()
  await Promise.resolve()
  assert.deepEqual(calls, ['probe', 'first'])
  gate.resolve()
  assert.equal(await first, 'ok')
  await assert.rejects(next, /disconnected/)
  await assert.rejects(cancelled, { name: 'AbortError' })
  await router.onlineDevices(serial)
  assert.deepEqual(calls, ['probe', 'first', 'action', 'probe'])
})
