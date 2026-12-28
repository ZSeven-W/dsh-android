import type { ChildProcess } from 'node:child_process'
import { AdbToolchain, type AdbBinary, type AndroidDevice, type AndroidDeviceDetails, type ExecOptions } from './adb.js'

/** Additional devices implement only the operations shared by Android shells.
 * Install, emulation and direct logcat remain native adb capabilities. */
export interface ShellEndpoint {
  serial: string
  model: string
  probe(): Promise<AndroidDeviceDetails>
  run(args: readonly string[], options: ExecOptions): Promise<Buffer>
  frames(): ChildProcess
}

interface Snapshot {
  device: AndroidDevice
  details?: AndroidDeviceDetails
  until: number
}

/** Opt-in only. Neither device discovery nor a failing probe changes the
 * configured serial -> endpoint binding. Never derive an SSH host from input. */
export class DeviceRouter extends AdbToolchain {
  readonly #targets = new Map<string, ShellEndpoint>()
  readonly #cache = new Map<string, Snapshot>()
  readonly #pending = new Map<string, Promise<Snapshot>>()
  readonly #queue = new Map<string, Promise<void>>()
  #adbError = false

  constructor(targets: readonly ShellEndpoint[], adb?: AdbBinary) {
    super(adb)
    for (const target of targets) {
      if (this.#targets.has(target.serial)) throw new Error(`Duplicate device: ${target.serial}`)
      this.#targets.set(target.serial, target)
    }
  }

  override get available(): boolean { return super.available || this.#targets.size > 0 }
  isRemote(serial: string): boolean { return this.#targets.has(serial) }

  get discoveryNote(): string {
    return (this.#adbError ? 'ADB discovery failed; only configured remote devices are shown. ' : '')
      + 'Pass an explicit device/serial when remote devices are configured. For offline remotes check SSH trust, Termux and Shizuku.'
  }

  #snapshot(target: ShellEndpoint): Promise<Snapshot> {
    const { serial, model } = target
    const cached = this.#cache.get(serial)
    if (cached && cached.until > Date.now()) return Promise.resolve(cached)
    const pending = this.#pending.get(serial)
    if (pending) return pending
    const probe = (async (): Promise<Snapshot> => {
      try {
        const details = await target.probe()
        return { device: { serial, model, emulator: false, state: 'device' }, details, until: Date.now() + 30_000 }
      } catch {
        return { device: { serial, model, emulator: false, state: 'offline' }, until: Date.now() + 5_000 }
      }
    })().then(snapshot => {
      this.#cache.set(serial, snapshot)
      return snapshot
    }).finally(() => this.#pending.delete(serial))
    this.#pending.set(serial, probe)
    return probe
  }

  override async listDevices(serial?: string): Promise<AndroidDevice[]> {
    // A targeted action must not block on unrelated, sleeping phones.
    if (serial !== undefined) {
      const target = this.#targets.get(serial)
      if (target) return [{ ...(await this.#snapshot(target)).device }]
      return super.available ? super.listDevices() : []
    }
    const native = super.available ? super.listDevices() : Promise.resolve([])
    const [devices, snapshots] = await Promise.all([
      native.catch(() => undefined),
      Promise.all(Array.from(this.#targets.values(), target => this.#snapshot(target))),
    ])
    this.#adbError = devices === undefined
    return [...(devices ?? []).filter(d => !this.isRemote(d.serial)), ...snapshots.map(s => ({ ...s.device }))]
  }

  override async onlineDevices(serial?: string): Promise<AndroidDevice[]> {
    return (await this.listDevices(serial)).filter(device => device.state === 'device')
  }

  override async deviceDetails(device: AndroidDevice): Promise<AndroidDeviceDetails> {
    const target = this.#targets.get(device.serial)
    if (!target) return super.deviceDetails(device)
    return { serial: target.serial, model: target.model, ...(await this.#snapshot(target)).details }
  }

  override async exec(args: readonly string[], options: ExecOptions = {}) {
    if (options.serial && this.isRemote(options.serial)) {
      throw new Error(`This operation requires native adb, not ${options.serial}`)
    }
    return super.exec(args, options)
  }

  override async shell(serial: string, args: readonly string[], options: ExecOptions = {}) {
    if (!this.isRemote(serial)) return super.shell(serial, args, options)
    return (await this.execOut(serial, args, options)).toString('utf8').replace(/\r\n/g, '\n')
  }

  override async execOut(serial: string, args: readonly string[], options: ExecOptions = {}) {
    const target = this.#targets.get(serial)
    if (!target) return super.execOut(serial, args, options)
    // Serialize shell calls per phone, not across the fleet. The PNG loop has
    // its own channel. Never send a queued action after its deadline.
    const deadline = Date.now() + (options.timeoutMs ?? 30_000)
    const task = (this.#queue.get(serial) ?? Promise.resolve()).then(async () => {
      options.signal?.throwIfAborted()
      const timeoutMs = deadline - Date.now()
      if (timeoutMs <= 0) throw new Error(`Command expired waiting for ${serial}`)
      try {
        return await target.run(args, { ...options, timeoutMs })
      } catch (error) {
        this.#cache.delete(serial)
        throw error
      }
    })
    const tail = task.then(() => {}, () => {})
    this.#queue.set(serial, tail)
    try { return await task } finally {
      if (this.#queue.get(serial) === tail) this.#queue.delete(serial)
    }
  }

  override spawnExecOut(serial: string, args: readonly string[]): ChildProcess {
    const target = this.#targets.get(serial)
    if (!target) return super.spawnExecOut(serial, args)
    if (args.length !== 1 || args[0] !== 'while :; do screencap -p; done') {
      throw new Error('Remote streams only support screen capture')
    }
    const child = target.frames()
    child.once('close', () => this.#cache.delete(serial))
    return child
  }
}
