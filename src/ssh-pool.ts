import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface SshRunOptions {
  timeoutMs?: number
  maxBuffer?: number
  signal?: AbortSignal
  /** Explicit opt-in for side-effect-free commands only. */
  readOnly?: boolean
}

type Failure = 'transport' | 'remote' | 'spawn' | 'timeout' | 'aborted' | 'maxBuffer' | 'disposed' | 'notConnected'

// Never attach the underlying execFile error: its message includes the remote
// command (possibly user input), stderr and sometimes stdout.
export class SshError extends Error {
  constructor(
    readonly alias: string, readonly kind: Failure, readonly reason: string = kind,
    readonly exitCode: number | null = null, readonly transient = false,
  ) {
    super(`SSH ${alias}: ${reason}${exitCode === null ? '' : ` (exit ${exitCode})`}`)
    this.name = kind === 'aborted' ? 'AbortError' : 'SshError'
  }
}

function classify(alias: string, code: number, stderr: string): SshError {
  if (code !== 255) return new SshError(alias, 'remote', 'remote command failed', code)
  if (/host key|offending key/i.test(stderr)) return new SshError(alias, 'transport', 'host-key', code)
  if (/permission denied|publickey|authentication/i.test(stderr)) {
    return new SshError(alias, 'transport', 'authentication', code)
  }
  // 255 may also be the remote exit status. Retry only on known link errors.
  if (/connection (reset|refused|timed out|closed|aborted)|broken pipe|closed by remote host|no route to host|network is unreachable|server .* not responding|mux_client_.*failed/i.test(stderr)) {
    return new SshError(alias, 'transport', 'transient-network', code, true)
  }
  return new SshError(alias, 'remote', 'ssh or remote command failed', code)
}

function check(alias: string, command: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,122}$/.test(alias)) throw new TypeError('Invalid ssh alias')
  if (!command || command.includes('\0')) throw new TypeError('Invalid ssh command')
}

function argv(socket: string, stream = false): string[] {
  const options = [
    'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'VerifyHostKeyDNS=no',
    'PubkeyAuthentication=yes', 'PreferredAuthentications=publickey', 'IdentityAgent=none', 'IdentitiesOnly=yes',
    'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'ForwardAgent=no',
    'ForwardX11=no', 'ClearAllForwardings=yes', 'PermitLocalCommand=no', 'ConnectTimeout=10',
    'ServerAliveInterval=15', 'ServerAliveCountMax=3', `ControlPath=${socket}`,
    stream ? 'ControlMaster=no' : 'ControlMaster=auto', 'ControlPersist=300',
  ]
  return ['-T', '-x', '-a', ...options.flatMap(option => ['-o', option]), '--']
}

/** One private namespace per plugin instance. OpenSSH owns connection lifetime
 * and recreates an expired master on demand. Streams use a separate channel. */
export class SshPool {
  readonly #sockets = new Map<string, string>()
  readonly #connected = new Set<string>()
  readonly #active = new Map<string, Promise<void>>()
  readonly #children = new Map<ChildProcess, Promise<void>>()
  #dir?: string
  #closing?: Promise<void>

  #track(child: ChildProcess): void {
    this.#children.set(child, new Promise<void>(resolve => {
      child.once('close', () => { this.#children.delete(child); resolve() })
    }))
  }

  async run(alias: string, command: string, options: SshRunOptions = {}): Promise<Buffer> {
    check(alias, command)
    const { timeoutMs = 30_000, maxBuffer = 32 * 1024 * 1024, signal } = options
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError('Invalid timeoutMs')
    if (!Number.isSafeInteger(maxBuffer) || maxBuffer <= 0) throw new RangeError('Invalid maxBuffer')
    if (this.#closing) throw new SshError(alias, 'disposed')
    const deadline = Date.now() + timeoutMs
    let socket = this.#sockets.get(alias)
    if (!socket) {
      this.#dir ??= mkdtempSync(join(tmpdir(), 'dsha-'))
      socket = join(this.#dir, `s${this.#sockets.size}`)
      this.#sockets.set(alias, socket)
    }
    // No concurrent first connections. Only wait for the active operation,
    // never share its output, cancellation signal or error with another caller.
    while (this.#active.has(alias)) {
      const active = this.#active.get(alias)!
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new SshError(alias, 'aborted'))
        if (signal?.aborted) return abort()
        const timer = setTimeout(() => reject(new SshError(alias, 'timeout')), Math.max(0, deadline - Date.now()))
        signal?.addEventListener('abort', abort, { once: true })
        void active.then(() => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve() })
      })
    }
    const args = [...argv(socket), alias, command]
    const invoke = (): Promise<Buffer> => new Promise((resolve, reject) => {
      const timeout = deadline - Date.now()
      if (this.#closing) return reject(new SshError(alias, 'disposed'))
      if (signal?.aborted) return reject(new SshError(alias, 'aborted'))
      if (timeout <= 0) return reject(new SshError(alias, 'timeout'))
      const child = execFile('ssh', args, { encoding: 'buffer', timeout, maxBuffer, signal, killSignal: 'SIGKILL' },
        (error, stdout, stderr) => {
          if (this.#closing) return reject(new SshError(alias, 'disposed'))
          if (signal?.aborted) return reject(new SshError(alias, 'aborted'))
          if (!error) return resolve(stdout)
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new SshError(alias, 'maxBuffer'))
          if (error.killed) return reject(new SshError(alias, 'timeout'))
          if (typeof error.code !== 'number') return reject(new SshError(alias, 'spawn'))
          reject(classify(alias, error.code, stderr.toString('utf8')))
        })
      this.#track(child)
      child.stdin?.end()
    })
    const operation = invoke().catch(error => {
      if (options.readOnly === true && error instanceof SshError && error.transient) return invoke()
      throw error
    })
    this.#active.set(alias, operation.then(() => {}, () => {}))
    try {
      const result = await operation
      this.#connected.add(alias)
      return result
    } catch (error) {
      this.#connected.delete(alias)
      throw error
    } finally { this.#active.delete(alias) }
  }

  stream(alias: string, command: string): ChildProcess {
    check(alias, command)
    if (this.#closing) throw new SshError(alias, 'disposed')
    const socket = this.#sockets.get(alias)
    if (!socket || !this.#connected.has(alias)) throw new SshError(alias, 'notConnected')
    // A mux master inherits the frame pipe. Killing its client alone can then
    // leave capture running and prevent close. Own the stream's SSH process
    // independently, so video cannot stall interactive command traffic either.
    const child = spawn('ssh', [...argv('none', true), alias, command], { stdio: 'pipe' })
    this.#track(child)
    return child
  }

  dispose(): Promise<void> {
    return this.#closing ??= this.#close()
  }

  async #close(): Promise<void> {
    for (const child of this.#children.keys()) child.kill('SIGKILL')
    // Ask masters to release any inherited stdio before waiting for close.
    await Promise.all(Array.from(this.#sockets, ([alias, socket]) => new Promise<void>(resolve => {
      execFile('ssh', ['-O', 'exit', '-o', `ControlPath=${socket}`, '--', alias],
        { timeout: 3000, killSignal: 'SIGKILL' }, () => resolve())
    })))
    await Promise.all(this.#children.values())
    if (this.#dir) rmSync(this.#dir, { recursive: true, force: true })
  }
}
