/**
 * The private desktop: one compositor on the machine's own graphics drivers,
 * two D-Bus buses closed to the machine, the accessibility registry they
 * carry, and the environment the model's programs run in. Everything it
 * starts is its own child, and everything is taken down with it.
 * @module
 */

import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import type { SubprocessHandle, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { reasons } from '../error.ts'
import { DBus } from './dbus.ts'
import { Sway } from './sway.ts'

/** What a desktop child printed on stdout; every desktop child collects its stdout. */
function printed(handle: SubprocessHandle): string {
  const reader = handle.collected.stdout as SubprocessOutputReader
  return reader.readFrom(0).text
}

/** What a desktop child printed on stderr; a child that collects none reads empty. */
function complained(handle: SubprocessHandle): string {
  return handle.collected.stderr?.readFrom(0).text.trim() ?? ''
}

/** An error from a desktop child that carries what it printed on stderr, when it printed anything. */
function failure(handle: SubprocessHandle, message: string): Error {
  const why = complained(handle)
  return new Error(why.length > 0 ? `${message}; stderr: ${why}` : message)
}

/** What the desktop needs from its host. */
export interface DesktopOptions {
  /** Where the desktop's private home (state, copies of executables) is created. */
  readonly home: string
  /** The desktop's size in pixels. */
  readonly size: { readonly width: number; readonly height: number }
  /** The bundled compositor runtime; a machine without one runs an installed compositor. */
  readonly runtime?: string
  /** The graphics card's render node. */
  readonly gpu?: string
  /** Spawns the desktop's own processes and the model's programs. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Receives what goes wrong while the desktop runs. */
  readonly log?: (line: string) => void
  /** How long the compositor gets to come up (ms); tests shorten this. */
  readonly timeoutMs?: number
  /** Where the machine's accessibility bus configuration lives; tests point this elsewhere. */
  readonly a11yBusConfig?: string
  /** Where the machine's accessibility registry lives; tests point this elsewhere. */
  readonly registryPaths?: readonly string[]
}

/** The part of a spawn the desktop fills in per program. */
export interface ProgramRequest {
  /** Program to run. */
  readonly command: string
  /** Arguments for the program. */
  readonly args?: readonly string[]
  /** Working directory for the program. */
  readonly cwd?: string
}

/** How long the compositor gets to come up by default (ms). */
const START_TIMEOUT_MS = 15_000

/** How often the desktop polls a socket or a file it waits for (ms). */
const POLL_MS = 60

/** The longest socket path a D-Bus session bus accepts, in bytes (`sun_path`'s NUL included). */
const SESSION_SOCKET_LIMIT = 99

/** The private directories a desktop's programs keep their files in, under the run dir. */
const PRIVATE_DIRS = ['home', 'config', 'cache', 'data'] as const

/** How long a reaped pid gets between SIGTERM and SIGKILL (ms). */
const REAP_GRACE_MS = 1_500

/** Where the machine's accessibility registry lives, by distribution. */
/** Where the machine's accessibility registry lives by default. */
const REGISTRY_PATHS: readonly string[] = ['/usr/lib/at-spi2-registryd', '/usr/libexec/at-spi2-registryd']

/** Where the machine's accessibility bus configuration lives. */
/** Where the machine's accessibility bus configuration lives by default. */
const A11Y_BUS_CONFIG = '/usr/share/defaults/at-spi2/accessibility.conf'

/** The name the desktop's session bus answers the accessibility lookup under. */
const A11Y_BUS_NAME = 'org.a11y.Bus'

/** The socket names and configs of one desktop, written before anything runs. */
function writeConfigs(dir: string, size: { width: number; height: number }): { sessionSocket: string; a11ySocket: string } {
  const sessionSocket = join(dir, 'bus-session')
  const a11ySocket = join(dir, 'bus-a11y')
  writeFileSync(join(dir, 'session.conf'), `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${sessionSocket}</listen>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`)
  writeFileSync(join(dir, 'sway-config'), `output HEADLESS-1 mode ${size.width}x${size.height}
xwayland enable
exec env > ${join(dir, 'sway.env')}
`)
  return { sessionSocket, a11ySocket }
}

/** Whether a path exists. */
function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/** Waits for a predicate, polling. */
async function waitFor(ready: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const until = Date.now() + timeoutMs
  for (;;) {
    if (ready()) return
    if (Date.now() >= until) throw new Error(`the desktop did not finish in time: ${what}`)
    await new Promise((resolve) => { setTimeout(resolve, POLL_MS) })
  }
}

/** The first complete line a spawned process prints, once it is there. */
async function firstLine(handle: SubprocessHandle, timeoutMs: number, what: string): Promise<string> {
  const has = (): boolean => printed(handle).includes('\n')
  const winner = await Promise.race([
    (async () => { await waitFor(has, timeoutMs, what); return 'printed' as const })(),
    handle.done.then(() => 'gone' as const),
  ])
  const text = printed(handle).trim()
  const why = text.length > 0 ? text : 'no output'
  if (winner !== 'printed') throw failure(handle, `the desktop's ${what} exited before printing its address: ${why}`)
  /* v8 ignore next 1 -- a split always yields a first line. */
  const line = (printed(handle).split('\n')[0] ?? '').trim()
  if (line.length === 0) throw new Error(`the desktop's ${what} printed no address`)
  return line
}

/** Waits a moment; rejects when the process exited during it. */
async function stayingUp(handle: SubprocessHandle, what: string): Promise<void> {
  const outcome = await Promise.race([
    handle.done,
    new Promise<'up'>((resolve) => { setTimeout(() => { resolve('up') }, 300) }),
  ])
  if (outcome !== 'up') throw failure(handle, `the desktop's ${what} exited at once: ${printed(handle).trim()}`)
}

/** The environment of one spawned desktop process: its sockets and nothing of the host's. */
function childEnv(dir: string, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { XDG_RUNTIME_DIR: dir, ...extra }
}

/** The collect-mode stdout a desktop process gets. */
const COLLECT = { maxBytes: 16_000 } as const

/** The grace a desktop process gets before its termination escalates. */
const GRACE_MS = 5_000

/**
 * Whether a pid is alive; EPERM still means the process exists.
 * @param pid - the process to look for.
 * @returns whether the system knows the pid.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Throws when the session bus's socket path is past the daemon's byte limit.
 * dbus-daemon refuses paths over 99 bytes, and the install path must not decide
 * whether the desktop can start: the run dir lives on a short path.
 * @param socketPath - the socket path the bus would listen on.
 */
function assertShortSocket(socketPath: string): void {
  const bytes = Buffer.byteLength(socketPath)
  if (bytes > SESSION_SOCKET_LIMIT) {
    throw new Error(`the desktop's runtime directory is too deep for its D-Bus socket: ${socketPath} is ${String(bytes)} bytes and dbus-daemon accepts at most ${String(SESSION_SOCKET_LIMIT)} (shorten TMPDIR)`)
  }
}

/** What one desktop records for the sweep: its run dir, its children, and the harness that owns it. */
interface DesktopState {
  /** The run dir (sockets, configs, the programs' private directories). */
  readonly run: string
  /** The pids of the desktop's own children. */
  readonly pids: readonly number[]
  /** The pid of the harness that started the desktop. */
  readonly host: number
}

/**
 * Reaps the desktops of harnesses that are gone: every `desktop-*` directory
 * under the app-runner home whose state names a host that no longer runs has
 * the pids it names signalled and its directories removed. A directory without
 * a state file (one from a build before the file existed) is left alone, and a
 * directory whose host lives belongs to another session.
 * @param home - the app-runner home the desktops live under.
 * @param log - receives what the sweep reaped.
 */
export function sweepStaleDesktops(home: string, log?: (line: string) => void): void {
  let entries: readonly string[]
  try {
    entries = readdirSync(home)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith('desktop-')) continue
    const dir = join(home, entry)
    let state: Partial<DesktopState> | undefined
    try {
      state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Partial<DesktopState>
    } catch {
      log?.(`app-runner: leaving ${entry} alone; it has no state to reap by`)
      continue
    }
    if (typeof state.host === 'number' && alive(state.host)) continue
    for (const pid of state.pids ?? []) {
      if (typeof pid !== 'number' || !alive(pid)) continue
      try {
        process.kill(pid, 'SIGTERM')
        const kill = setTimeout(() => {
          if (!alive(pid)) return
          try { process.kill(pid, 'SIGKILL') } catch { /* gone in time */ }
        }, REAP_GRACE_MS)
        kill.unref()
      } catch { /* already gone */ }
    }
    if (typeof state.run === 'string') rmSync(state.run, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
    log?.(`app-runner: reaped the desktop a harness that is gone left behind (${entry})`)
  }
}

/**
 * An installed compositor's executable as a plain copy inside the desktop's
 * private home. Distributions ship the compositor with file capabilities —
 * Arch's sway carries `cap_sys_nice` — and a kernel or container that refuses
 * capability exec cannot run the installed binary in place; a content copy
 * carries none of them and runs everywhere. An unresolved name comes back as
 * it is, and the spawn behaves like before.
 * @param program - the compositor's name as it is on PATH.
 * @param dir - the desktop's private home, which receives the copy (never the
 *   short run dir: `/tmp` may be noexec).
 * @returns the copy's path, or the unchanged name when nothing on PATH resolves.
 */
export function compositorExecutable(program: string, dir: string): string {
  const found = (process.env.PATH ?? '').split(delimiter)
    .map(directory => join(directory, program))
    .find((candidate) => {
      try { return statSync(candidate).isFile() } catch { return false }
    })
  if (found === undefined) return program
  const copy = join(dir, basename(program))
  copyFileSync(found, copy)
  return copy
}

/**
 * One private desktop. A session that runs programs owns one; two sessions
 * never share a desktop, so what one session's programs hold — keyboard
 * focus above all — is never another session's.
 */
export class Desktop {
  /** The private home: state and copies of executables, removed with the desktop. */
  readonly home: string
  /** The runtime directory: sockets, configs, and what the compositor wrote. */
  readonly dir: string
  /** The environment the model's programs run in. */
  readonly env: NodeJS.ProcessEnv = {}
  private readonly options: DesktopOptions
  private readonly children: SubprocessHandle[] = []
  private readonly bus: DBus
  private a11y: DBus | undefined
  private client: Sway | undefined
  private disposed = false

  private constructor(
    home: string,
    dir: string,
    bus: DBus,
    options: DesktopOptions,
    children: SubprocessHandle[],
    addresses: { sessionBus: string; a11yBus: string; wayland: string; display: string },
  ) {
    this.home = home
    this.dir = dir
    this.bus = bus
    this.options = options
    this.children.push(...children)
    // The private directories keep the model's programs out of the user's
    // configuration: their HOME and XDG roots are the desktop's own, and the
    // user's X11 cookie does not reach them (Xwayland under the private sway
    // carries its own authority).
    this.env = {
      XDG_RUNTIME_DIR: dir,
      WAYLAND_DISPLAY: addresses.wayland,
      DISPLAY: addresses.display,
      DBUS_SESSION_BUS_ADDRESS: addresses.sessionBus,
      AT_SPI_BUS_ADDRESS: addresses.a11yBus,
      HOME: join(dir, 'home'),
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_CACHE_HOME: join(dir, 'cache'),
      XDG_DATA_HOME: join(dir, 'data'),
      XAUTHORITY: undefined,
    }
  }

  /**
   * Starts a desktop: the buses, the compositor, and the accessibility registry.
   * A start that fails takes down what it started before the error surfaces.
   * @param options - what the desktop needs from its host.
   * @returns the desktop, ready to run programs.
   */
  static async start(options: DesktopOptions): Promise<Desktop> {
    const timeout = options.timeoutMs ?? START_TIMEOUT_MS
    // The run dir is short on purpose: dbus-daemon refuses a socket path over
    // 99 bytes, and whether a desktop can start must not depend on where the
    // tree was extracted. The private home stays next to the harness home for
    // the sweep and for executable copies.
    assertShortSocket(join(tmpdir(), 'dslrh-XXXXXX', 'bus-session'))
    const home = mkdtempSync(join(options.home, 'desktop-'))
    const dir = mkdtempSync(join(tmpdir(), 'dslrh-'))
    const children: SubprocessHandle[] = []
    let bus: DBus | undefined
    const remember = (): void => {
      const state: DesktopState = {
        run: dir,
        pids: children.flatMap(child => child.pid === undefined ? [] : [child.pid]),
        host: process.pid,
      }
      try {
        writeFileSync(join(home, 'state.json'), JSON.stringify(state))
      } catch { /* without state the sweep leaves this desktop to its host */ }
    }
    const spawn = (spec: SubprocessSpawnSpec): SubprocessHandle => {
      const handle = options.spawn(spec)
      children.push(handle)
      remember()
      return handle
    }

    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      for (const name of PRIVATE_DIRS) mkdirSync(join(dir, name), { recursive: true, mode: 0o700 })
      const { a11ySocket } = writeConfigs(dir, options.size)
      remember()

      const sessionBus = await firstLine(spawn({
        argv: ['dbus-daemon', '--nopidfile', '--nofork', '--print-address', `--config-file=${join(dir, 'session.conf')}`],
        cwd: dir,
        stdio: { stdin: 'ignore', stdout: COLLECT, stderr: COLLECT },
        graceMs: GRACE_MS,
      }), timeout, 'session bus')
      await stayingUp(children.at(-1) as SubprocessHandle, 'session bus')

      const a11yConfig = options.a11yBusConfig ?? A11Y_BUS_CONFIG
      if (!exists(a11yConfig)) throw new Error('the machine has no accessibility bus configuration, so programs cannot be read')
      const a11yBus = await firstLine(spawn({
        argv: ['dbus-daemon', '--nopidfile', '--nofork', '--print-address', `--address=unix:path=${a11ySocket}`, `--config-file=${a11yConfig}`],
        cwd: dir,
        stdio: { stdin: 'ignore', stdout: COLLECT, stderr: COLLECT },
        graceMs: GRACE_MS,
      }), timeout, 'accessibility bus')
      await stayingUp(children.at(-1) as SubprocessHandle, 'accessibility bus')

      // Toolkits ask the session bus whether accessibility is on and where its bus lives; the
      // desktop answers itself, so no launcher of the machine's is started.
      const connected = await DBus.connect(sessionBus).catch((error: unknown) => {
        throw new Error(`the desktop's session bus could not be reached: ${reasons(error)}`)
      })
      bus = connected
      connected.serve('/org/a11y/bus', {
        'org.a11y.Bus': { GetAddress: () => ['s', [a11yBus]] },
        'org.a11y.Status': { IsEnabled: true, ScreenReaderEnabled: true },
      })
      await connected.own(A11Y_BUS_NAME)

      const bundled = options.runtime === undefined ? undefined : join(options.runtime, 'bin', 'sway')
      // One renderer choice for both the bundled compositor and its installed fallback.
      const renderers = options.gpu === undefined ? {} : { WLR_RENDER_DRM_DEVICE: options.gpu }
      const swayArgv = (program: string): readonly string[] => [program, '-c', join(dir, 'sway-config'), '-d']
      const installed = bundled === undefined ? compositorExecutable('sway', home) : undefined
      const swayEnv = childEnv(dir, {
        SWAYSOCK: join(dir, 'sway.sock'),
        WLR_BACKENDS: 'headless',
        WLR_LIBINPUT_NO_DEVICES: '1',
        WLR_NO_HARDWARE_CURSORS: '1',
        ...renderers,
        ...(options.runtime === undefined ? {} : { XKB_CONFIG_ROOT: join(options.runtime, 'share', 'xkb-data', 'xkb') }),
      })
      spawn({ argv: swayArgv(bundled ?? installed ?? 'sway'), cwd: dir, stdio: { stdin: 'ignore', stdout: { maxBytes: 256_000 }, stderr: { maxBytes: 256_000 } }, graceMs: GRACE_MS, env: swayEnv })
      let swayHandle = children.at(-1) as SubprocessHandle
      // The compositor either brings its socket up or exits. An exit at any point
      // before the socket exists — not a race against a fixed probe window, which
      // a sandboxed launch chain can outlast — tries an installed compositor, and
      // the child's stderr is the reason a failure reports.
      const socketUp = waitFor(() => exists(join(dir, 'sway.sock')), timeout, 'the compositor socket')
      if (bundled === undefined) {
        try {
          await socketUp
        } catch (error) {
          throw failure(swayHandle, (error as Error).message)
        }
      } else {
        const state = await Promise.race([
          socketUp.then(() => 'up' as const, () => 'mute' as const),
          swayHandle.done.then(() => 'gone' as const),
        ])
        if (state === 'gone') {
          const why = complained(swayHandle)
          options.log?.(`the bundled compositor did not start; an installed one is tried${why.length > 0 ? ` (${why})` : ''}`)
          spawn({
            argv: swayArgv(compositorExecutable('sway', home)),
            cwd: dir,
            stdio: { stdin: 'ignore', stdout: { maxBytes: 256_000 }, stderr: { maxBytes: 256_000 } },
            graceMs: GRACE_MS,
            // A runtime installed without a listed card runs on the machine's default render node.
            env: childEnv(dir, {
              SWAYSOCK: join(dir, 'sway.sock'),
              WLR_BACKENDS: 'headless',
              WLR_LIBINPUT_NO_DEVICES: '1',
              WLR_NO_HARDWARE_CURSORS: '1',
              ...renderers,
            }),
          })
          swayHandle = children.at(-1) as SubprocessHandle
          try {
            await waitFor(() => exists(join(dir, 'sway.sock')), timeout, 'the compositor socket')
          } catch (error) {
            throw failure(swayHandle, (error as Error).message)
          }
        } else if (state === 'mute') {
          throw failure(swayHandle, 'the desktop did not finish in time: the compositor socket')
        }
      }
      // One tree read proves the compositor answers.
      try {
        const probe = await Sway.connect(join(dir, 'sway.sock'), 2_000)
        try {
          await probe.windows()
        } finally {
          probe.dispose()
        }
      } catch (error) {
        /* v8 ignore next 1 -- the silent-compositor test ends the input here; the remapper counts this throw twice. */
        throw failure(swayHandle, `the compositor did not answer: ${reasons(error)}`)
      }
      try {
        await waitFor(() => exists(join(dir, 'sway.env')), timeout, 'the compositor environment')
      } catch (error) {
        throw failure(swayHandle, (error as Error).message)
      }

      const environment = readFileSync(join(dir, 'sway.env'), 'utf8')
      const read = (name: string): string => {
        const line = environment.split('\n').find(line => line.startsWith(`${name}=`))
        if (line === undefined) throw new Error(`the compositor environment has no ${name}`)
        return line.slice(name.length + 1)
      }
      // DISPLAY exists for the X11 programs that run under Xwayland.
      const addresses: { sessionBus: string; a11yBus: string; wayland: string; display: string } = {
        sessionBus, a11yBus, wayland: read('WAYLAND_DISPLAY'), display: read('DISPLAY'),
      }

      const registry = (options.registryPaths ?? REGISTRY_PATHS).find(path => exists(path))
      if (registry !== undefined) {
        spawn({
          argv: [registry],
          cwd: dir,
          stdio: { stdin: 'ignore', stdout: COLLECT, stderr: COLLECT },
          graceMs: GRACE_MS,
          env: childEnv(dir, { DBUS_SESSION_BUS_ADDRESS: sessionBus, AT_SPI_BUS_ADDRESS: a11yBus }),
        })
      } else {
        options.log?.('the machine has no accessibility registry, so programs are started without one')
      }

      return new Desktop(home, dir, connected, options, children, addresses)
    } catch (error) {
      // A failed start leaves nothing behind: every child this desktop started is
      // taken down, and both of its directories are removed, before the reason
      // surfaces. (A harness killed outright is swept on the next start.)
      bus?.close()
      for (const child of [...children].reverse()) child.terminate()
      await Promise.all(children.map(child => child.waitForExit().catch(() => undefined)))
      rmSync(dir, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
      throw error
    }
  }

  /**
   * A second connection to the accessibility bus, where programs publish their trees.
   * @returns the connected bus.
   */
  async treeBus(): Promise<DBus> {
    if (this.a11y !== undefined) return this.a11y
    /* v8 ignore next 1 -- the desktop always publishes its a11y bus before a tree is read. */
    const bus = await DBus.connect(this.env.AT_SPI_BUS_ADDRESS ?? '')
    this.a11y = bus
    return bus
  }

  /**
   * The compositor connection of the desktop.
   * @returns the connected client.
   */
  async windows(): Promise<Sway> {
    if (this.client !== undefined) return this.client
    const client = await Sway.connect(join(this.dir, 'sway.sock'))
    this.client = client
    return client
  }

  /**
   * Spawns one program of the model's, with the desktop's sockets and buses in its environment.
   * @param request - the program, its arguments, and its working directory.
   * @param signal - cancellation of the spawn.
   * @returns the process id behind the program, when the platform published one.
   */
  async run(request: ProgramRequest, signal?: AbortSignal): Promise<number | undefined> {
    await Promise.resolve()
    if (this.disposed) throw new Error('the desktop is closed')
    const handle = this.options.spawn({
      argv: [request.command, ...request.args ?? []],
      cwd: request.cwd ?? this.dir,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 256_000 }, stderr: { maxBytes: 256_000 } },
      graceMs: GRACE_MS,
      signal,
      env: this.env,
    })
    this.children.push(handle)
    return handle.pid
  }

  /**
   * Stops one program the desktop started.
   * @param pid - the process id {@link Desktop.run} published.
   */
  stop(pid: number): void {
    for (const child of this.children) {
      if (child.pid === pid) child.terminate()
    }
  }

  /**
   * Takes the desktop down: every program, the registry, the buses, and the compositor.
   * @returns when everything is gone and the runtime directories removed.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.client?.dispose()
    this.a11y?.close()
    for (const child of this.children.splice(0).reverse()) child.terminate()
    this.bus.close()
    /* v8 ignore next 1 -- the unobservable-child test exercises the contained failure above. */
    await Promise.all(this.children.map(child => child.waitForExit().catch(() => undefined)))
    rmSync(this.dir, { recursive: true, force: true })
    rmSync(this.home, { recursive: true, force: true })
  }
}
