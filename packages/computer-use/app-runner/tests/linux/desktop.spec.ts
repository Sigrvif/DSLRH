/**
 * The desktop lifecycle against real buses and a scripted compositor: the
 * order the children start in, the environment programs get, the fallback to
 * an installed compositor, and the teardown.
 */
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessCollectedOutputs, SubprocessHandle, SubprocessOutputRead, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { Desktop, sweepStaleDesktops, type DesktopOptions } from '../../src/linux/desktop.ts'
import { DBus } from '../../src/linux/dbus.ts'

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version']).status === 0

/** A scripted child: what it printed, whether it stays up, and what it was asked with. */
class FakeChild implements SubprocessHandle {
  readonly stdin = undefined
  readonly stdout = undefined
  readonly stderr = undefined
  readonly control = undefined
  readonly collected: SubprocessCollectedOutputs
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  private printed = ''

  constructor(
    readonly spec: SubprocessSpawnSpec,
    private readonly terminations: string[],
    readonly pid: number | undefined,
    /** Lines that appear on stdout, one per poll of the reader. */
    prints: readonly string[],
    exits = false,
  ) {
    this.pending.push(...prints.map(line => `${line}\n`))
    this.collected = {
      stdout: {
        readFrom: (from: number): SubprocessOutputRead => {
          this.drain()
          return { text: this.printed.slice(from), nextOffset: Math.max(from, this.printed.length), lossy: false }
        },
      },
    }
    this.done = exits
      ? Promise.resolve({ exitCode: 1, signal: null })
      : new Promise((resolve) => { this.settle = resolve })
  }

  private settle: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void = () => {}
  private readonly pending: string[] = []

  private drain(): void {
    while (this.pending.length > 0) this.printed += this.pending.shift() ?? ''
  }

  /** Puts a line on the child's stdout. */
  print(line: string): void {
    this.pending.push(`${line}\n`)
  }

  /** Puts raw text on the child's stdout, without a line to end it. */
  printRaw(text: string): void {
    this.pending.push(text)
  }

  terminate(): void {
    this.terminations.push(this.spec.argv.join(' '))
    this.settle({ exitCode: null, signal: 'SIGTERM' })
  }

  private unobservable = false

  /** Makes the child exit as soon as it is asked about, the way a crash does. */
  exitsNow(): void {
    this.settle({ exitCode: 1, signal: null })
  }

  /** Makes `waitForExit` reject, the way a provider that lost the process does. */
  breakObservation(): void {
    this.unobservable = true
  }

  waitForExit(): Promise<boolean> {
    if (this.unobservable) return Promise.reject(new Error('the process is no longer observable'))
    return this.done.then(() => true)
  }
}

/** The fake sway IPC server a started desktop is answered by. */
class FakeCompositor {
  private readonly server: Server
  private socket: Socket | undefined
  private received = Buffer.alloc(0)

  constructor(path: string) {
    this.server = createServer((socket) => {
      this.socket = socket
      socket.on('data', (chunk) => { this.receive(chunk) })
    })
    this.server.listen(path)
  }

  private receive(chunk: Buffer): void {
    this.received = Buffer.concat([this.received, chunk])
    for (;;) {
      if (this.received.length < 14) return
      const length = this.received.readUInt32LE(6)
      const total = 14 + length
      if (this.received.length < total) return
      const type = this.received.readUInt32LE(10)
      this.received = this.received.subarray(total)
      if (type === 4) {
        const head = Buffer.alloc(14)
        head.write('i3-ipc', 0, 'ascii')
        const body = Buffer.from('{"type":"root"}', 'utf8')
        head.writeUInt32LE(body.length, 6)
        head.writeUInt32LE(4, 10)
        this.socket?.write(Buffer.concat([head, body]))
      }
    }
  }

  stop(): void {
    this.socket?.destroy()
    this.server.close()
  }
}

const counter = { children: 0 }

/** Everything one desktop run produced. */
interface Started {
  readonly home: string
  readonly desktop: Desktop
  readonly children: FakeChild[]
  readonly terminations: string[]
}

/** A spawn that runs the real `dbus-daemon`, fakes the compositor, and records everything. */
function fakeSpawn(terminations: string[], children: FakeChild[], compositors: FakeCompositor[], options: { daemonPrints?: boolean; swayExits?: boolean } = {}): DesktopOptions['spawn'] {
  return (spec: SubprocessSpawnSpec) => {
    const program = spec.argv[0] ?? ''
    if (program === 'dbus-daemon') {
      if (hasDaemon && options.daemonPrints !== false) {
        // The real daemon prints its address; the fake child pipes it through.
        const real = nodeSpawn(program, spec.argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
        const child = new FakeChild(spec, terminations, real.pid, [], false)
        real.stdout.on('data', (chunk) => {
          for (const line of String(chunk).split('\n')) if (line.includes('unix:')) child.print(line.trim())
        })
        children.push(child)
        return child
      }
      const child = new FakeChild(spec, terminations, ++counter.children, [], true)
      children.push(child)
      return child
    }
    if (program.endsWith('sway')) {
      // The bundled compositor is the runtime's bin/sway; only that one fails —
      // the fallback (an installed compositor or its copy in the desktop dir) runs.
      if (options.swayExits === true && program.endsWith('/bin/sway')) {
        const child = new FakeChild(spec, terminations, ++counter.children, [], true)
        children.push(child)
        return child
      }
      const sock = spec.env?.SWAYSOCK ?? ''
      compositors.push(new FakeCompositor(sock))
      const envFile = join(sock, '..', 'sway.env')
      setTimeout(() => { writeFileSync(envFile, 'WAYLAND_DISPLAY=wayland-9\nDISPLAY=:77\n') }, 60)
      const child = new FakeChild(spec, terminations, ++counter.children, [], false)
      children.push(child)
      return child
    }
    const child = new FakeChild(spec, terminations, ++counter.children, [], false)
    children.push(child)
    return child
  }
}

describe.skipIf(!hasDaemon)('the private desktop', () => {
  const homes: string[] = []
  const compositors: FakeCompositor[] = []
  // The desktop's run dir is on the temp path, outside these tests' homes, so a
  // desktop a test leaves open would leak it: every started one is disposed.
  const desktops: Desktop[] = []

  afterEach(async () => {
    for (const desktop of desktops.splice(0)) await desktop.dispose().catch(() => undefined)
    for (const compositor of compositors.splice(0)) compositor.stop()
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /** A desktop start with the common options, kept for the cleanup. */
  async function started(over: Partial<DesktopOptions> = {}): Promise<Started> {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    const terminations: string[] = []
    const children: FakeChild[] = []
    const desktop = await Desktop.start({
      home,
      size: { width: 800, height: 600 },
      timeoutMs: 3_000,
      spawn: over.spawn ?? fakeSpawn(terminations, children, compositors, {}),
      ...over,
    })
    desktops.push(desktop)
    return { home, desktop, children, terminations }
  }

  it('starts its children in order and hands programs the desktop environment', async () => {
    const { desktop, children, terminations } = await started({ gpu: '/dev/dri/renderD128', runtime: '/tmp/nowhere' })
    const dir = desktop.dir
    const sessionConf = readFileSync(join(dir, 'session.conf'), 'utf8')
    expect(sessionConf).toContain(`<listen>unix:path=${join(dir, 'bus-session')}</listen>`)
    const swayConf = readFileSync(join(dir, 'sway-config'), 'utf8')
    expect(swayConf).toContain('output HEADLESS-1 mode 800x600')
    expect(swayConf).toContain('xwayland enable')
    expect(children.map(child => child.spec.argv[0])).toEqual(['dbus-daemon', 'dbus-daemon', expect.stringContaining('sway'), '/usr/lib/at-spi2-registryd'])
    await expect(desktop.run({ command: 'true' })).resolves.toBeGreaterThan(0)
    const program = children.at(-1) as FakeChild
    expect(program.spec.env).toMatchObject({
      XDG_RUNTIME_DIR: dir,
      DBUS_SESSION_BUS_ADDRESS: desktop.env.DBUS_SESSION_BUS_ADDRESS,
      AT_SPI_BUS_ADDRESS: desktop.env.AT_SPI_BUS_ADDRESS,
    })
    expect(desktop.env.WAYLAND_DISPLAY).toBe('wayland-9')
    expect(desktop.env.DISPLAY).toBe(':77')
    // The program keeps its files in the desktop, not in the user's home, and the
    // user's X11 cookie is a tombstone rather than an inherited grant.
    expect(program.spec.env).toMatchObject({
      HOME: join(dir, 'home'),
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_DATA_HOME: join(dir, 'data'),
    })
    expect(program.spec.env !== undefined && 'XAUTHORITY' in program.spec.env).toBe(true)
    expect(program.spec.env?.XAUTHORITY).toBeUndefined()
    for (const name of ['home', 'config', 'cache', 'data']) expect(statSync(join(dir, name)).isDirectory()).toBe(true)
    expect(terminations).toEqual([])
  })

  it('answers the accessibility lookup the toolkits make', async () => {
    const { desktop } = await started()
    const toolkit = await DBus.connect(desktop.env.DBUS_SESSION_BUS_ADDRESS ?? '')
    try {
      const [address] = await toolkit.call('org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress')
      expect(address).toBe(desktop.env.AT_SPI_BUS_ADDRESS)
      const [enabled] = await toolkit.call('org.a11y.Bus', '/org/a11y/bus', 'org.freedesktop.DBus.Properties', 'Get', 'ss', ['org.a11y.Status', 'IsEnabled'])
      expect(enabled).toEqual({ signature: 'b', value: true })
    } finally {
      toolkit.close()
    }
  })

  it('connects to the compositor it started, and stops a program by process id', async () => {
    const { desktop, children, terminations } = await started()
    const sway = await desktop.windows()
    await expect(sway.windows()).resolves.toEqual([])
    expect(await desktop.windows()).toBe(sway)
    const pid = await desktop.run({ command: 'true', args: ['--x'] })
    const program = children.at(-1) as FakeChild
    expect(program.spec.argv).toEqual(['true', '--x'])
    desktop.stop(pid ?? 0)
    expect(terminations).toContain('true --x')
    sway.dispose()
  })

  it('starts no registry where the machine has none, and says so', async () => {
    const logs: string[] = []
    const { children } = await started({ registryPaths: [], log: (line) => { logs.push(line) } })
    expect(children.map(child => child.spec.argv[0])).not.toContain('/usr/lib/at-spi2-registryd')
    expect(logs).toEqual(['the machine has no accessibility registry, so programs are started without one'])
  })

  it('falls back to an installed compositor when the bundled one exits at once', async () => {
    const logs: string[] = []
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    // An installed compositor is resolvable whatever the machine ships: a stub
    // named sway on PATH, which the fallback copies capability-free.
    const stub = mkdtempSync(join(tmpdir(), 'dsh-bin-'))
    homes.push(stub)
    writeFileSync(join(stub, 'sway'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const previous = process.env.PATH
    process.env.PATH = `${stub}:${previous ?? ''}`
    try {
      const terminations: string[] = []
      const children: FakeChild[] = []
      const desktop = await Desktop.start({
        home,
        size: { width: 10, height: 10 },
        timeoutMs: 3_000,
        runtime: '/tmp/nowhere',
        gpu: '/dev/dri/renderD128',
        log: (line) => { logs.push(line) },
        spawn: fakeSpawn(terminations, children, compositors, { swayExits: true }),
      })
      const sways = children.filter(child => String(child.spec.argv[0]).endsWith('sway'))
      expect(sways.length).toBe(2)
      // The bundled compositor is the runtime's bin/sway; the fallback runs a
      // capability-free copy of the installed one, inside the desktop's private home.
      expect(sways[0]?.spec.argv[0]).toContain('bin')
      expect(sways[1]?.spec.argv[0]).toBe(join(desktop.home, 'sway'))
      expect(existsSync(join(desktop.home, 'sway'))).toBe(true)
      expect(logs).toContain('the bundled compositor did not start; an installed one is tried')
      for (const compositor of compositors.splice(0)) compositor.stop()
      await desktop.dispose()
    } finally {
      process.env.PATH = previous
    }
  })

  it('reports a bus daemon that exits at once', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 500,
      spawn: fakeSpawn([], [], [], { daemonPrints: false }),
    })).rejects.toThrow(/exited/)
  })

  it('reports a bus daemon that exits before printing a whole line', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 400,
      spawn: (spec) => {
        if (spec.argv[0] === 'dbus-daemon') {
          // The daemon printed half a line when it died.
          const child = new FakeChild(spec, [], ++counter.children, [], false)
          child.printRaw('half an address')
          child.exitsNow()
          return child
        }
        return new FakeChild(spec, [], ++counter.children, [], false)
      },
    })).rejects.toThrow('exited before printing its address: half an address')
  })

  it('reports a bus daemon whose first line is empty', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 400,
      spawn: (spec) => {
        if (spec.argv[0] === 'dbus-daemon') {
          return new FakeChild(spec, [], ++counter.children, ['', 'unix:path=/tmp/never'], false)
        }
        return new FakeChild(spec, [], ++counter.children, [], false)
      },
    })).rejects.toThrow('printed no address')
  })

  it('reports a bus daemon that exits right after printing', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 500,
      spawn: (spec) => {
        if (spec.argv[0] === 'dbus-daemon') {
          return new FakeChild(spec, [], ++counter.children, ['unix:path=/tmp/never'], true)
        }
        return new FakeChild(spec, [], ++counter.children, [], false)
      },
    })).rejects.toThrow('exited at once')
  })

  it('reports a machine without an accessibility bus configuration', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      a11yBusConfig: join(home, 'no-such-accessibility.conf'),
      spawn: fakeSpawn([], [], [], {}),
    })).rejects.toThrow('no accessibility bus configuration')
  })

  it('reports a compositor whose environment is incomplete', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    const terminations: string[] = []
    const children: FakeChild[] = []
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 3_000,
      spawn: (spec) => {
        if (spec.argv[0] === 'dbus-daemon' && hasDaemon) {
          const real = nodeSpawn(spec.argv[0], spec.argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
          const child = new FakeChild(spec, terminations, real.pid, [], false)
          real.stdout.on('data', (chunk) => {
            for (const line of String(chunk).split('\n')) if (line.includes('unix:')) child.print(line.trim())
          })
          children.push(child)
          return child
        }
        const sock = spec.env?.SWAYSOCK ?? ''
        compositors.push(new FakeCompositor(sock))
        // The compositor answers, but writes an environment without the display names.
        setTimeout(() => { writeFileSync(join(sock, '..', 'sway.env'), 'SOMETHING_ELSE=1\n') }, 60)
        const child = new FakeChild(spec, terminations, ++counter.children, [], false)
        children.push(child)
        return child
      },
    })).rejects.toThrow('environment has no')
  })

  it('reports a compositor that never answers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 400,
      spawn: (spec) => {
        if (spec.argv[0] === 'dbus-daemon') {
          return new FakeChild(spec, [], ++counter.children, ['unix:path=/tmp/never'], false)
        }
        writeFileSync(spec.env?.SWAYSOCK ?? '', 'not a socket')
        return new FakeChild(spec, [], ++counter.children, [], false)
      },
    })).rejects.toThrow()
  })

  it('refuses to run programs after it is closed, and is safe to close twice', async () => {
    const { desktop } = await started()
    await desktop.dispose()
    await expect(desktop.run({ command: 'true' })).rejects.toThrow('the desktop is closed')
    await expect(desktop.dispose()).resolves.toBeUndefined()
  })

  it('takes everything down with it', async () => {
    const { desktop, children, terminations } = await started()
    await desktop.run({ command: 'true' })
    // One child can no longer be observed; its teardown failure is contained.
    const unobservable = children.find(child => child.spec.argv[0] === 'true') as FakeChild
    unobservable.breakObservation()
    await desktop.dispose()
    expect(terminations.some(line => line.includes('dbus-daemon'))).toBe(true)
    expect(terminations.some(line => line.includes('sway'))).toBe(true)
    expect(terminations.some(line => line === 'true')).toBe(true)
    expect(existsSync(desktop.dir)).toBe(false)
    expect(existsSync(desktop.home)).toBe(false)
  })

  it('keeps its sockets on a short path, whatever the install path', async () => {
    const long = mkdtempSync(join(tmpdir(), 'dsh-an-extremely-long-install-directory-name-'.padEnd(70, 'x')))
    homes.push(long)
    const desktop = await Desktop.start({
      home: long,
      size: { width: 10, height: 10 },
      timeoutMs: 3_000,
      spawn: fakeSpawn([], [], compositors, {}),
    })
    try {
      // The run dir is the temp dir's, not the install path's: the session bus's
      // socket stays inside dbus-daemon's 99-byte limit even from a deep tree.
      expect(desktop.dir.startsWith(tmpdir())).toBe(true)
      expect(Buffer.byteLength(join(desktop.dir, 'bus-session'))).toBeLessThanOrEqual(99)
      expect(desktop.home.startsWith(long)).toBe(true)
    } finally {
      await desktop.dispose()
    }
  })

  it('refuses a TMPDIR too deep for its D-Bus socket, naming the limit', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    const previous = process.env.TMPDIR
    process.env.TMPDIR = join(home, 'x'.repeat(120))
    try {
      await expect(Desktop.start({
        home,
        size: { width: 10, height: 10 },
        timeoutMs: 200,
        spawn: fakeSpawn([], [], [], {}),
      })).rejects.toThrow(/too deep for its D-Bus socket: .* accepts at most 99/)
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
    }
    // The guard runs before anything is created.
    expect(readdirSync(home)).toEqual([])
  })

  it('takes its children and its directories down when a start fails', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    const terminations: string[] = []
    let runDir = ''
    await expect(Desktop.start({
      home,
      size: { width: 10, height: 10 },
      timeoutMs: 500,
      spawn: (spec) => {
        if (spec.argv[0] === 'dbus-daemon') {
          runDir = spec.cwd
          return new FakeChild(spec, terminations, ++counter.children, [], true)
        }
        return new FakeChild(spec, terminations, ++counter.children, [], false)
      },
    })).rejects.toThrow(/exited/)
    expect(runDir).not.toBe('')
    expect(terminations.some(line => line.includes('dbus-daemon'))).toBe(true)
    expect(existsSync(runDir)).toBe(false)
    expect(readdirSync(home)).toEqual([])
  })

  it('reaps the desktops of harnesses that are gone, and leaves the rest alone', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-'))
    homes.push(home)
    const runDir = join(home, 'run-of-the-dead')
    const deadDir = join(home, 'desktop-dead')
    mkdirSync(runDir, { recursive: true })
    mkdirSync(deadDir, { recursive: true })
    const victim = nodeSpawn('sleep', ['30'], { stdio: 'ignore' })
    try {
      writeFileSync(join(deadDir, 'state.json'), JSON.stringify({ run: runDir, pids: [victim.pid], host: 999_999 }))
      const oldDir = join(home, 'desktop-predates-state')
      const liveDir = join(home, 'desktop-of-a-live-harness')
      mkdirSync(oldDir, { recursive: true })
      mkdirSync(liveDir, { recursive: true })
      writeFileSync(join(liveDir, 'state.json'), JSON.stringify({ run: join(home, 'not-ours'), pids: [], host: process.pid }))
      const logs: string[] = []
      sweepStaleDesktops(home, (line) => { logs.push(line) })
      expect(existsSync(deadDir)).toBe(false)
      expect(existsSync(runDir)).toBe(false)
      expect(existsSync(oldDir)).toBe(true)
      expect(existsSync(liveDir)).toBe(true)
      expect(logs.some(line => line.includes('no state to reap by'))).toBe(true)
      expect(logs.some(line => line.includes('reaped the desktop'))).toBe(true)
      await vi.waitFor(() => {
        expect(() => { process.kill(victim.pid as number, 0) }).toThrow()
      }, 5_000)
    } finally {
      victim.kill('SIGKILL')
    }
  })
})
