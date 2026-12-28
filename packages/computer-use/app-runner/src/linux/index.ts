/**
 * The Linux driver: the model's programs run on a private desktop of their
 * own — a hidden compositor on the machine's graphics drivers, with its own
 * buses — so nothing a program does reaches the user's seat. Reading runs
 * over the accessibility tree, acting runs through the elements themselves
 * or a virtual pointer and keyboard, and pictures are cut from the
 * compositor's own screenshot program.
 * @module
 */

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { AppError } from '../error.ts'
import type { Driver, DriverTable, DriverTarget } from '../driver.ts'
import type { Box, ClickAt, Element, Image, InputEvent, ObserveOptions, Snapshot, StartSpec } from '../types.ts'
import { Accessibility } from './atspi.ts'
import { captureRegion } from './capture.ts'
import { Desktop, sweepStaleDesktops } from './desktop.ts'
import { keymapWith, modifierKey, planKey, planType, spareCode, STABLE_KEYMAP, type Tap } from './keys.ts'
import { waitForTypedValue } from './settle.ts'
import { workspaceName, type SwayWindow } from './sway.ts'
import { BUTTON, MOD, VirtualSeat, wheelNotches, type WheelCarry } from './wire.ts'

/** How far one wheel action rolls. */
const SCROLL_NOTCHES = 3

/** How long the keyboard takes over after a keymap swap (ms). */
const KEYMAP_SETTLE_MS = 30

/** How long a program gets to show a window by default (ms). */
const WINDOW_TIMEOUT_MS = 10_000

/** The pause between two typed keystrokes, so no program drops one (ms). */
const KEY_REPEAT_MS = 3

/** The element cap of the settle read that follows typing: enough for any real form. */
const TYPE_SETTLE_ELEMENTS = 400

/** Where the bundled compositor runtime sits in the archive. */
const RUNTIME_DIR = 'compositor-runtime'

/** The states the observation carries, in the observation's words. */
const SHARED_STATES = new Set(['checked', 'disabled', 'editable', 'expanded', 'focused', 'modal', 'pressed', 'read_only', 'selected'])

/** What the driver needs from its host. */
export interface LinuxDriverOptions {
  /** Where the desktop's runtime directories are created (the harness home). */
  readonly home: string
  /** The desktop's size. */
  readonly size: { readonly width: number; readonly height: number }
  /** The bundled compositor runtime, when this build carries one. */
  readonly runtime?: string
  /** The graphics card's render node, when the settings list one. */
  readonly gpu?: string
  /** Spawns the desktop's processes and the model's programs. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Receives what goes wrong while the desktop runs. */
  readonly log?: (line: string) => void
  /** How long a program gets to show its first window (ms); tests shorten this. */
  readonly windowTimeoutMs?: number
}

/**
 * The driver of one session's desktop. The desktop starts with the first
 * program and goes away with the last; two sessions never share one, so what
 * one session's programs hold — keyboard focus above all — is never another
 * session's.
 */
export class LinuxDesktopDriver implements Driver {
  readonly kind = 'app' as const
  /** The hidden desktop holds no window of the user's; the panel's live view is the way in. */
  readonly canShow = false

  private desktop: Desktop | undefined
  private seat: VirtualSeat | undefined
  private starting: Promise<Desktop> | undefined
  /** Whether the desktops a dead harness left behind have been reaped. */
  private swept = false
  /** The window ids the driver has already laid out, by target. */
  private readonly laidOut = new Map<string, Set<number>>()
  /** The launched process root of each target, so stopping closes its whole tree. */
  private readonly roots = new Map<string, number>()
  /** The wheel's unspent pixels, so a smooth wheel's small deltas add up. */
  private readonly wheel: WheelCarry = { x: 0, y: 0 }

  constructor(private readonly options: LinuxDriverOptions) {}

  /**
   * Starts a program on the session's desktop: its workspace is made current,
   * the program runs, and its first window is waited for.
   * @param spec - the program, its arguments, and its working directory.
   * @returns the target the later calls address.
   */
  async start(spec: StartSpec): Promise<DriverTarget> {
    /* v8 ignore next 1 -- the driver.spec runs this throw on this machine. */
    if (spec.url !== undefined) throw new AppError('unsupported', 'Opening web pages is not available on this system.')
    if (spec.command === undefined || spec.command.length === 0) throw new AppError('unsupported', 'A program needs a command.')
    const desktop = await this.up()
    const workspace = workspaceName(`app-${Date.now()}-${Math.floor(Math.random() * 10_000)}`)
    const sway = await desktop.windows()
    await sway.run(`workspace ${workspace}`)
    const pid = await desktop.run({
      command: spec.command,
      ...(spec.args === undefined ? {} : { args: spec.args }),
      ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
    })
    /* v8 ignore next 1 -- Node publishes every pid the spawner takes; the guard is for providers that cannot. */
    if (pid === undefined) throw new AppError('failed', `Could not start ${JSON.stringify(spec.command)}: the system published no process id.`)
    /* v8 ignore next 1 -- the window-timeout option is the test's lever; production keeps the default. */
    const window = await sway.windowIn(workspace, this.options.windowTimeoutMs ?? WINDOW_TIMEOUT_MS)
    if (window === undefined) {
      desktop.stop(pid)
      throw new AppError('failed', `${JSON.stringify(spec.command)} ran but showed no window. A program without a window cannot be driven here; if it is a launcher or wrapper, start the real GUI executable instead, or use app_start { url } for a web page.`)
    }
    const id = `linux-${window.id}`
    this.roots.set(id, pid)
    return { id, pid: window.pid, width: window.width, height: window.height, place: workspace }
  }

  /**
   * Reads the program's interface: its accessibility tree, and its window as a picture when asked.
   * @param target - the target to read.
   * @param options - the element limit, a subtree to stay within, and whether to take a picture.
   * @returns what the program shows.
   */
  async observe(target: DriverTarget, options: ObserveOptions): Promise<Snapshot> {
    const seen = await this.sighting(target)
    /* v8 ignore next 1 -- a started target always carries its pid; the zero is the unstarted corner. */
    const application = await (await this.a11y()).application(target.pid ?? 0)
    if (application === undefined) {
      return {
        /* v8 ignore next 1 -- the fixture's window always carries its title. */
        title: seen.window.name === '' ? target.id : seen.window.name,
        elements: [],
        ...(options.screenshot === true ? { image: await this.picture(target, seen) } : {}),
      }
    }
    const tree = await (await this.a11y()).tree(application, Math.max(options.maxElements, 1))
    const origin = relativeTo(tree.nodes[0]?.extents, seen.window)
    const elements: Element[] = tree.nodes.map(node => ({
      ref: node.ref,
      role: node.role,
      name: node.name,
      ...(node.value === undefined ? {} : { value: node.value }),
      states: node.states.filter(state => SHARED_STATES.has(state)).map(state => state.replace('_', '-')),
      depth: node.depth,
      /* v8 ignore next 1 -- the fixture reports a box for every element it registers. */
      ...(node.extents === undefined ? {} : { box: boxOf(node.extents, origin) }),
      clickable: node.clickable,
      editable: node.editable,
    }))
    const within = options.within === undefined ? elements : subtree(elements, options.within)
    return {
      /* v8 ignore next 1 -- the fixture's window always carries its title. */
      title: seen.window.name === '' ? target.id : seen.window.name,
      elements: within,
      truncated: tree.truncated || elements.length > within.length,
      /* v8 ignore next 1 -- the screenshot arms run with and without one in the suite. */
      ...(options.screenshot === true ? { image: await this.picture(target, seen) } : {}),
    }
  }

  /**
   * Clicks an element through its own action, or a position through the pointer.
   * @param target - the target to click in.
   * @param at - the element, the position in window pixels, or the wheel direction.
   */
  async click(target: DriverTarget, at: ClickAt): Promise<void> {
    if (at.ref !== undefined) {
      await (await this.a11y()).activate(at.ref)
      return
    }
    const seat = await this.seatOf()
    await this.focus(target)
    if (at.scroll !== undefined) {
      const scrollSeen = await this.sighting(target)
      seat.move(scrollSeen.window.x + scrollSeen.window.width / 2, scrollSeen.window.y + scrollSeen.window.height / 2)
      const notches = at.scroll === 'up'
        ? [0, -SCROLL_NOTCHES]
        : at.scroll === 'down'
          ? [0, SCROLL_NOTCHES]
          : at.scroll === 'left'
            ? [-SCROLL_NOTCHES, 0]
            : [SCROLL_NOTCHES, 0]
      /* v8 ignore next 1 -- both notches are always present in the four directions above. */
      seat.scroll(notches[0] ?? 0, notches[1] ?? 0)
      return
    }
    if (at.x === undefined || at.y === undefined) throw new AppError('unsupported', 'A click needs an element, or x and y, or scroll.')
    const where = await this.onWindow(target, at.x, at.y)
    seat.move(where.x, where.y)
    seat.click()
  }

  /**
   * Types text: straight into an editable element when one is named, otherwise as keystrokes.
   * The action returns once the tree carries the text (bounded), so the
   * observation the runner takes next quotes what was typed.
   * @param target - the target to type into.
   * @param text - the text, as on a keyboard.
   * @param ref - the element whose text the input replaces.
   */
  async type(target: DriverTarget, text: string, ref: string | undefined): Promise<void> {
    if (ref !== undefined) {
      await (await this.a11y()).replace(ref, text)
      await this.settled(target, text)
      return
    }
    const seat = await this.seatOf()
    await this.focus(target)
    const plan = planType(text)
    if (plan.spares.length > 0) {
      await seat.setKeymap(keymapWith(plan.spares))
      await pause(KEYMAP_SETTLE_MS)
      for (const step of plan.steps) {
        this.tapStep(seat, step, plan.spares)
        await pause(KEY_REPEAT_MS)
      }
      await seat.setKeymap(STABLE_KEYMAP)
      await pause(KEYMAP_SETTLE_MS)
      await this.settled(target, text)
      return
    }
    for (const step of plan.steps) {
      this.tapStep(seat, step, [])
      await pause(KEY_REPEAT_MS)
    }
    await this.settled(target, text)
  }

  /**
   * Waits, bounded, until the typed text shows in an editable element, so the
   * next observation is not read before the toolkit has processed the input.
   * @param target - the target the text went to.
   * @param text - the text that was typed.
   */
  private async settled(target: DriverTarget, text: string): Promise<void> {
    await waitForTypedValue(async () => {
      const a11y = await this.a11y()
      const application = await a11y.application(target.pid ?? 0)
      if (application === undefined) return []
      return (await a11y.tree(application, TYPE_SETTLE_ELEMENTS)).nodes
    }, text)
  }

  /** Taps one step of a typing plan; characters without a stable key tap their spare. */
  private tapStep(seat: VirtualSeat, step: Tap, spares: readonly string[]): void {
    if ('char' in step) {
      const code = spareCode(spares, step.char)
      /* v8 ignore next 1 -- every spare the plan asks for is in the keymap it came from. */
      if (code !== undefined) seat.tap({ code })
      return
    }
    seat.tap({ code: step.code, shift: step.shift })
  }

  /**
   * Presses one key or combination on the program.
   * @param target - the target to press the key on.
   * @param key - the combination, written as the tools take it: `Return`, `ctrl+s`.
   */
  async key(target: DriverTarget, key: string): Promise<void> {
    const seat = await this.seatOf()
    await this.focus(target)
    const combo = planKey(key)
    if ('char' in combo.tap) {
      const spares = [combo.tap.char]
      await seat.setKeymap(keymapWith(spares))
      await pause(KEYMAP_SETTLE_MS)
      const code = spareCode(spares, combo.tap.char)
      /* v8 ignore next 1 -- the accented key's spare is the one the keymap carries. */
      if (code !== undefined) seat.tap({ code, ctrl: combo.ctrl, alt: combo.alt, logo: combo.logo })
      await seat.setKeymap(STABLE_KEYMAP)
      await pause(KEYMAP_SETTLE_MS)
      return
    }
    seat.tap({ code: combo.tap.code, ctrl: combo.ctrl, alt: combo.alt, logo: combo.logo, shift: combo.shift })
  }

  /**
   * The program's window as a picture, cut from the compositor's own screenshot.
   * @param target - the target to capture.
   * @returns the PNG bytes and their size.
   */
  async frame(target: DriverTarget): Promise<Image> {
    return this.picture(target, await this.sighting(target))
  }

  /**
   * Forwards one input event of the panel's to the program.
   * @param target - the target the event is for.
   * @param event - the pointer, wheel, or key event in window pixels.
   */
  async input(target: DriverTarget, event: InputEvent): Promise<void> {
    const seat = await this.seatOf()
    await this.focus(target)
    switch (event.type) {
      case 'pointerMove': {
        const at = await this.onWindow(target, event.x, event.y)
        seat.move(at.x, at.y)
        return
      }
      case 'pointerDown':
      case 'pointerUp': {
        const at = await this.onWindow(target, event.x, event.y)
        seat.move(at.x, at.y)
        seat.button(BUTTON[event.button], event.type === 'pointerDown')
        return
      }
      case 'wheel': {
        // A wheel acts where the pointer is: the panel sends the position it
        // was rolled over, and the program under that position scrolls.
        const at = await this.onWindow(target, event.x, event.y)
        seat.move(at.x, at.y)
        const [notchesX, notchesY] = wheelNotches(event.deltaX, event.deltaY, this.wheel)
        seat.scroll(notchesX, notchesY)
        return
      }
      case 'keyDown':
      case 'keyUp': {
        const down = event.type === 'keyDown'
        // A modifier named on its own is held in the modifier state itself.
        const held = modifierKey(event.key)
        if (held !== undefined) {
          const modifierOf: Readonly<Record<number, number>> = { 37: MOD.ctrl, 50: MOD.shift, 64: MOD.alt, 133: MOD.logo }
          /* v8 ignore next 1 -- a held modifier always carries its mask; the zero is the release-without-hold corner. */
          seat.modifiers(down ? modifierOf[held] ?? 0 : 0)
          return
        }
        const combo = planKey(event.key)
        /* v8 ignore next 1 -- the panel sends key codes, never held characters. */
        if ('char' in combo.tap) throw new AppError('unsupported', `The keyboard cannot hold ${JSON.stringify(event.key)}.`)
        /* v8 ignore next 1 -- a plain key carries no modifiers, so the mask arms above the key never fire here. */
        const mask = (combo.ctrl ? MOD.ctrl : 0) | (combo.alt ? MOD.alt : 0) | (combo.logo ? MOD.logo : 0) | (combo.shift ? MOD.shift : 0)
        /* v8 ignore next 1 -- ditto. */
        if (mask !== 0) seat.modifiers(mask)
        seat.key(combo.tap.code, down)
        /* v8 ignore next 1 -- ditto. */
        if (mask !== 0 && !down) seat.modifiers(0)
        return
      }
    }
  }

  /**
   * The hidden desktop has nothing on the user's screen to bring forward.
   * @throws always: the panel's live view is the way in.
   */
  async show(): Promise<void> {
    await Promise.resolve()
    throw new AppError('unsupported', 'The program runs on a hidden desktop; its live view is in the panel.')
  }

  /**
   * Whether the program still has a window.
   * @param target - the target to check.
   * @returns true while the compositor lists a window of the program.
   */
  async alive(target: DriverTarget): Promise<boolean> {
    return await this.sighting(target).then(sighting => sighting.windows.length > 0, () => false)
  }

  /**
   * Closes the program.
   * @param target - the target to close.
   */
  async stop(target: DriverTarget): Promise<void> {
    const desktop = await this.up()
    const root = this.roots.get(target.id) ?? target.pid ?? 0
    this.roots.delete(target.id)
    this.laidOut.delete(target.id)
    desktop.stop(root)
  }

  /**
   * Takes the session's desktop down.
   */
  async dispose(): Promise<void> {
    this.seat?.close()
    this.seat = undefined
    this.starting = undefined
    const desktop = this.desktop
    this.desktop = undefined
    this.laidOut.clear()
    this.roots.clear()
    await desktop?.dispose()
  }

  /** The accessibility reader of the desktop, over its own bus. */
  protected async a11y(): Promise<Accessibility> {
    const desktop = await this.up()
    const bus = await desktop.treeBus()
    return new Accessibility((destination, path, iface, member, signature, args, timeoutMs) =>
      bus.call(destination, path, iface, member, signature, args, timeoutMs))
  }

  /** The desktop, started on first use. */
  private async up(): Promise<Desktop> {
    if (this.desktop !== undefined) return this.desktop
    /* v8 ignore next 1 -- two starts racing is the runner's serialized order; the integration drives one at a time. */
    if (this.starting !== undefined) return this.starting
    mkdirSync(this.options.home, { recursive: true })
    if (!this.swept) {
      this.swept = true
      sweepStaleDesktops(this.options.home, this.options.log)
    }
    const started = Desktop.start({
      home: this.options.home,
      size: this.options.size,
      /* v8 ignore next 1 -- the integration always runs from the test runtime; the wiring suite covers the empty arm. */
      ...(this.options.runtime === undefined ? {} : { runtime: this.options.runtime }),
      /* v8 ignore next 1 -- the integration names the render node; the wiring suite covers the empty arm. */
      ...(this.options.gpu === undefined ? {} : { gpu: this.options.gpu }),
      spawn: this.options.spawn,
      /* v8 ignore next 1 -- the silent-desktop arms run in the wiring suite's log test. */
      ...(this.options.log === undefined ? {} : { log: this.options.log }),
    }).then((desktop) => {
      this.desktop = desktop
      this.starting = undefined
      return desktop
    })
    this.starting = started
    return started
  }

  /** The virtual seat of the desktop, opened on first use. */
  private async seatOf(): Promise<VirtualSeat> {
    if (this.seat !== undefined) return this.seat
    const desktop = await this.up()
    /* v8 ignore next 1 -- the desktop always publishes its display before a seat is opened. */
    const seat = await VirtualSeat.open(join(desktop.dir, desktop.env.WAYLAND_DISPLAY ?? ''), {
      width: this.options.size.width,
      height: this.options.size.height,
    })
    this.seat = seat
    return seat
  }

  /** The windows of a target: its primary window and any others on its workspace, launcher children included. */
  private async sighting(target: DriverTarget): Promise<Sighting> {
    const desktop = await this.up()
    const sway = await desktop.windows()
    const windows = (await sway.windows()).filter(candidate =>
      target.place === undefined ? candidate.pid === target.pid : candidate.workspace === target.place)
    const window = windows.find(candidate => `linux-${candidate.id}` === target.id)
      ?? windows.find(candidate => candidate.pid === target.pid)
      ?? windows[0]
    if (window === undefined) throw new AppError('gone', 'The window of the program is gone.')
    // A program's first window fills its workspace; any later one floats above it, like a dialog.
    let known = this.laidOut.get(target.id)
    if (known === undefined) {
      known = new Set()
      this.laidOut.set(target.id, known)
    }
    for (const candidate of windows) {
      if (known.has(candidate.id)) continue
      known.add(candidate.id)
      /* v8 ignore next 1 -- a program's second window needs the program to open one; the fixture has one window. */
      if (candidate.id !== window.id) await sway.run(`[con_id=${candidate.id}] floating enable`)
    }
    return { window, windows }
  }

  /** Makes the target's workspace current and gives the program the keyboard. */
  private async focus(target: DriverTarget): Promise<void> {
    const desktop = await this.up()
    const sway = await desktop.windows()
    /* v8 ignore next 1 -- a Linux target always carries its place. */
    await sway.run(`workspace ${target.place ?? ''}`)
    /* v8 ignore next 1 -- a Linux target always carries its pid. */
    await sway.run(`[pid=${target.pid ?? 0}] focus`)
  }

  /** Turns a position in window pixels into a desktop position. */
  private async onWindow(target: DriverTarget, x: number, y: number): Promise<{ x: number; y: number }> {
    const seen = await this.sighting(target)
    return { x: seen.window.x + x, y: seen.window.y + y }
  }

  /** Cuts the target's windows out of the desktop. */
  private async picture(_target: DriverTarget, seen: Sighting): Promise<Image> {
    const desktop = await this.up()
    const box = boundsOf(seen.windows)
    /* v8 ignore next 1 -- the desktop always publishes its display before a picture is cut. */
    const data = await captureRegion(grimFor(this.options.runtime), { XDG_RUNTIME_DIR: desktop.dir, WAYLAND_DISPLAY: desktop.env.WAYLAND_DISPLAY ?? '' }, box)
    return { width: box.width, height: box.height, data }
  }
}

/** One target's sight: its primary window and every window of its process. */
interface Sighting {
  readonly window: SwayWindow
  readonly windows: readonly SwayWindow[]
}

/** Turns extents into a box in window pixels, once the origin is known. */
function boxOf(extents: readonly [number, number, number, number], origin: { x: number; y: number }): Box {
  return { x: extents[0] - origin.x, y: extents[1] - origin.y, width: extents[2], height: extents[3] }
}

/** Wayland reports element extents relative to the window; X11 reports them in workspace pixels. */
function relativeTo(first: readonly [number, number, number, number] | undefined, window: SwayWindow): { x: number; y: number } {
  /* v8 ignore next 1 -- a window frame with no reported box has no origin to subtract. */
  if (first === undefined) return { x: 0, y: 0 }
  /* v8 ignore next 1 -- X11-origin extents come from Xwayland windows, which this suite does not run. */
  return first[0] === 0 && first[1] === 0 ? { x: 0, y: 0 } : { x: window.x, y: window.y }
}

/** The elements of one subtree in document order. */
function subtree(elements: readonly Element[], root: string): readonly Element[] {
  const at = elements.findIndex(element => element.ref === root)
  if (at < 0) return elements
  /* v8 ignore next 1 -- the root of a subtree always exists when the walk found it. */
  const depth = elements[at]?.depth ?? 0
  /* v8 ignore next 1 -- both filter arms run for a within-look's document order. */
  return elements.filter((element, index) => index === at || (index > at && element.depth > depth))
}

/** The bounding box of several windows, in desktop pixels. */
function boundsOf(windows: readonly SwayWindow[]): { x: number; y: number; width: number; height: number } {
  const x = Math.min(...windows.map(window => window.x))
  const y = Math.min(...windows.map(window => window.y))
  return {
    x, y,
    width: Math.max(...windows.map(window => window.x + window.width)) - x,
    height: Math.max(...windows.map(window => window.y + window.height)) - y,
  }
}

/** A pause of a few milliseconds. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * The drivers of this machine: on Linux, one desktop per session for the
 * model's programs.
 * @param options - what the desktops need from the host.
 * @returns the table with the program driver of this machine, empty elsewhere.
 */
export function linuxDrivers(options: LinuxDriverOptions): DriverTable {
  /* v8 ignore next 1 -- this machine is Linux; the empty table is the other platforms' wiring. */
  if (process.platform !== 'linux') return {}
  return {
    app: () => Promise.resolve(new LinuxDesktopDriver(options)),
  }
}

/**
 * Where the archive's compositor runtime is expected, next to the bundled Node.
 * @param execPath - the harness's own executable path.
 * @returns the runtime root the archive lays out beside it.
 */
export function runtimeRoot(execPath: string): string {
  return join(execPath, '..', '..', '..', RUNTIME_DIR)
}

/**
 * The screenshot program: the runtime's when the build carries one, otherwise the machine's.
 * @param runtime - the runtime root, when there is one.
 * @returns the grim program's path or name.
 */
export function grimFor(runtime: string | undefined): string {
  if (runtime !== undefined) {
    const bundled = join(runtime, 'bin', 'grim')
    if (existsSync(bundled)) return bundled
  }
  return 'grim'
}
