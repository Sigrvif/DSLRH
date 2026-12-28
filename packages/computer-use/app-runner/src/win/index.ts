/**
 * The Windows driver: the model's programs run as real windows on the user's
 * desktop, held at the bottom of the stack and flagged so they can never be
 * activated — not even by clicking them. Reading runs over UI Automation,
 * acting runs through the elements themselves or input posted to the
 * program's window, pictures come from `PrintWindow`, and the only way a
 * program reaches the foreground is the user's own Take over. A helper
 * process, compiled on the machine from the source this package ships,
 * does the Win32 work and reports with every operation whether the
 * foreground window moved.
 * @module
 */

import { dirname } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { Driver, DriverTable, DriverTarget } from '../driver.ts'
import { rgbaFromBgra, encodePng } from '../png.ts'
import type { Box, ClickAt, Element, Image, InputEvent, ObserveOptions, Snapshot, StartSpec } from '../types.ts'
import { compileHelper } from './compile.ts'
import {
  LineReader,
  encodeRequest,
  numberAt,
  parseReply,
  readCapture,
  readTree,
  readVerdicts,
  readWindows,
  type HelperOk,
  type HelperReply,
  type HelperVerdict,
} from './protocol.ts'
import { AppError, reasons } from '../error.ts'

/** How long a program gets to show its first window by default (ms). */
const WINDOW_TIMEOUT_MS = 10_000

/** How long one helper operation may take by default (ms). */
const OP_TIMEOUT_MS = 20_000

/** The pause between two window polls while a program is starting (ms). */
const WINDOW_POLL_MS = 150

/** How far one wheel action rolls, in the units a Windows wheel notch is. */
const SCROLL_NOTCHES = 360

/** The states the observation carries, in the observation's words. */
const SHARED_STATES = new Set(['checked', 'disabled', 'editable', 'expanded', 'focused', 'modal', 'pressed', 'read_only', 'selected'])

/** What the driver needs from its host. */
export interface WindowsDriverOptions {
  /** Where the helper is compiled to (the harness home's `app-runner` place). */
  readonly home: string
  /** Spawns the helper. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Receives focus moves the helper saw, and anything else worth knowing. */
  readonly log?: (line: string) => void
  /** How long a program gets to show its first window (ms); tests shorten this. */
  readonly windowTimeoutMs?: number
  /** How long one helper operation may take (ms); tests shorten this. */
  readonly opTimeoutMs?: number
  /** The Windows directory; `%SystemRoot%` when left out. Tests name one. */
  readonly windir?: string
  /** The helper's source; the text this package ships when left out. Tests name one. */
  readonly source?: string
}

/** The reply of one helper operation that happened. */
type Reply = HelperOk

/**
 * One helper process. Requests go out as numbered JSON lines; replies come
 * back on the same pipe and are matched by number. The helper's death fails
 * everything still waiting, with its own last words attached.
 */
class Helper {
  private next = 1
  private readonly pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: unknown) => void; timer: NodeJS.Timeout }>()
  private readonly reader = new LineReader()
  private failed: string | undefined

  private constructor(
    private readonly handle: SubprocessHandle,
    private readonly stdin: Writable,
    stdout: Readable,
    private readonly options: { timeoutMs: number; log?: (line: string) => void },
  ) {
    stdout.setEncoding('utf8')
    stdout.on('data', (chunk: string) => { this.lines(chunk) })
    handle.done.then(
      (outcome) => { this.closed(`The helper exited (code ${outcome.exitCode}${outcome.signal === null ? '' : `, ${outcome.signal}`}). ${this.lastWords()}`) },
      (error: unknown) => { this.closed(`The helper died: ${reasons(error)}`) },
    )
  }

  /**
   * Spawns one helper.
   * @param options - where its executable is, the spawner to use, how long an operation may take, and where its lines go.
   * @returns the running helper.
   */
  static start(options: {
    exe: string
    spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
    timeoutMs: number
    log?: (line: string) => void
  }): Helper {
    const handle = options.spawn({
      argv: [options.exe],
      cwd: dirname(options.exe),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 8000 } },
      graceMs: 1000,
    })
    if (handle.stdin === undefined || handle.stdout === undefined) {
      handle.terminate()
      throw new AppError('failed', 'The helper was spawned without the pipes it talks over.')
    }
    // A failing pipe also announces itself on the stream; the write callback
    // reports it to the one request that was being sent.
    handle.stdin.on('error', () => {})
    const settings = { timeoutMs: options.timeoutMs, ...(options.log === undefined ? {} : { log: options.log }) }
    return new Helper(handle, handle.stdin, handle.stdout, settings)
  }

  /**
   * Runs one operation of the helper.
   * @param op - the operation's name.
   * @param args - the operation's arguments.
   * @returns the reply, with the foreground window it left behind.
   */
  call(op: string, args: Record<string, unknown>): Promise<Reply> {
    if (this.failed !== undefined) return Promise.reject(new AppError('failed', this.failed))
    const id = this.next++
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new AppError('failed', `The helper did not answer ${op} within ${this.options.timeoutMs} ms.`))
      }, this.options.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.stdin.write(encodeRequest(id, op, args), (error) => {
        if (!error) return
        const waiting = this.pending.get(id)
        if (waiting === undefined) return
        this.pending.delete(id)
        clearTimeout(timer)
        waiting.reject(new AppError('failed', `Could not reach the helper: ${error.message}`))
      })
    })
  }

  /**
   * Asks the helper to quit, gives it a moment, and takes the process down.
   */
  async stop(): Promise<void> {
    const done = this.handle.done.catch(() => ({ exitCode: null, signal: null }))
    if (this.failed === undefined) this.stdin.write(encodeRequest(this.next++, 'quit', {}))
    await Promise.race([done, new Promise((resolve) => { setTimeout(resolve, 800) })])
    this.handle.terminate()
    await done
  }

  /** What the helper said on its error pipe, for the record. */
  private lastWords(): string {
    const said = this.handle.collected.stderr?.readFrom(0).text.trim() ?? ''
    return said.length > 0 ? `It said: ${said.slice(-400)}` : ''
  }

  /** Fails everything still waiting, once, and remembers the why. */
  private closed(why: string): void {
    /* v8 ignore next 1 -- the exit facts settle once; the guard is for safety. */
    if (this.failed !== undefined) return
    this.failed = why
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer)
      waiting.reject(new AppError('failed', why))
    }
    this.pending.clear()
  }

  /** Reads the lines the helper wrote, and answers the requests they belong to. */
  private lines(chunk: string): void {
    for (const line of this.reader.push(chunk)) {
      if (line.trim().length === 0) continue
      let id: number
      let reply: HelperReply
      try {
        const parsed = parseReply(line)
        id = parsed.id
        reply = parsed.reply
      } catch (error) {
        this.options.log?.(`app-runner: a line the helper wrote could not be read (${reasons(error)}): ${line.slice(0, 120)}`)
        continue
      }
      const waiting = this.pending.get(id)
      if (waiting === undefined) {
        this.options.log?.(`app-runner: the helper answered a request that is no longer open (${id}).`)
        continue
      }
      this.pending.delete(id)
      clearTimeout(waiting.timer)
      if (reply.focus.changed && !reply.focus.ours) {
        this.options.log?.(`app-runner: while the helper worked, the foreground window moved to "${reply.focus.title}".`)
      }
      if (reply.ok) waiting.resolve(reply)
      else waiting.reject(new AppError('failed', reply.error))
    }
  }
}

/** A key combination, as the tools write it, split for the helper. */
interface Combo {
  readonly ctrl: boolean
  readonly shift: boolean
  readonly alt: boolean
  readonly logo: boolean
  /** The key itself: `Return`, `a`, `F5`. */
  readonly base: string
}

/** The Windows key a modifier word names, when the word is one. */
const MODIFIER_NAMES: Readonly<Record<string, string>> = {
  ctrl: 'Control',
  control: 'Control',
  shift: 'Shift',
  alt: 'Alt',
  logo: 'LWin',
  meta: 'LWin',
  super: 'LWin',
  win: 'LWin',
}

/**
 * Reads one modifier word.
 * @param word - the word a key combination is made of.
 * @returns the Windows key it names, or nothing when it is no modifier.
 */
function modifierKey(word: string): string | undefined {
  return MODIFIER_NAMES[word.toLowerCase()]
}

/**
 * Splits a key combination into its modifiers and its key.
 * @param key - the combination, as the tools take it: `Return`, `ctrl+s`.
 * @returns the modifiers and the key itself.
 */
function planCombo(key: string): Combo {
  const parts = key.length > 1 ? key.split('+') : [key]
  let ctrl = false
  let shift = false
  let alt = false
  let logo = false
  for (const part of parts.slice(0, -1)) {
    const modifier = modifierKey(part)
    if (modifier === undefined) throw new AppError('unsupported', `${JSON.stringify(part)} is not a key or a modifier this build can post.`)
    if (modifier === 'Control') ctrl = true
    else if (modifier === 'Shift') shift = true
    else if (modifier === 'Alt') alt = true
    else logo = true
  }
  /* v8 ignore next 1 -- a split never leaves no part behind. */
  let base = parts[parts.length - 1] ?? ''
  if (parts.length === 1) {
    const modifier = modifierKey(key)
    if (modifier !== undefined) base = modifier
  }
  return { ctrl, shift, alt, logo, base }
}

/**
 * The driver of one session's programs. The helper is compiled once and
 * runs once per driver; the programs are its windows' own, at the bottom of
 * the stack, never activated.
 */
export class WindowsAppDriver implements Driver {
  readonly kind = 'app' as const
  /** The windows are the user's own; the panel's Take over brings one forward. */
  readonly canShow = true

  private helper: Helper | undefined
  private starting: Promise<Helper> | undefined
  /** The processes this driver started and has not stopped. */
  private readonly started = new Set<number>()

  constructor(private readonly options: WindowsDriverOptions) {}

  /**
   * Starts a program: launched hidden, its windows flagged within moments of
   * appearing, the target resolved once the first window is on the stack.
   * @param spec - the program, its arguments, and its working directory.
   * @returns the target the later calls address.
   */
  async start(spec: StartSpec): Promise<DriverTarget> {
    if (spec.url !== undefined) throw new AppError('unsupported', 'Opening web pages is not available on this system.')
    if (spec.command === undefined || spec.command.length === 0) throw new AppError('unsupported', 'A program needs a command.')
    const helper = await this.up()
    const launched = await helper.call('launch', {
      command: spec.command,
      args: spec.args ?? [],
      ...(spec.cwd === undefined || spec.cwd.length === 0 ? {} : { cwd: spec.cwd }),
    })
    const pid = numberAt(launched.result, 'pid', 'launch')
    if (pid <= 0) throw new AppError('failed', `Could not start ${JSON.stringify(spec.command)}: the system published no process id.`)
    this.started.add(pid)
    const deadline = Date.now() + (this.options.windowTimeoutMs ?? WINDOW_TIMEOUT_MS)
    for (;;) {
      const windows = readWindows((await helper.call('windows', { pid })).result)
      const targets = windows.filter(window => window.console !== true)
      const primary = targets.find(window => window.visible) ?? targets[0]
      if (primary !== undefined) {
        return { id: `win-${pid}`, pid, width: primary.width, height: primary.height, place: String(primary.hwnd) }
      }
      if (Date.now() >= deadline) {
        const sawConsole = windows.some(window => window.console === true)
        await helper.call('close', { pid }).catch(() => {})
        this.started.delete(pid)
        throw new AppError('failed', sawConsole
          ? `${JSON.stringify(spec.command)} showed only a console window, not the GUI. If it is a launcher or wrapper, start the real GUI executable instead; for a web page use app_start { url } instead of launching its launcher.`
          : `${JSON.stringify(spec.command)} ran but showed no window. A program without a window cannot be driven here; if it is a launcher or wrapper, start the real GUI executable instead, or use app_start { url } for a web page.`)
      }
      await pause(WINDOW_POLL_MS)
    }
  }

  /**
   * Reads the program's interface: its UI Automation tree, and its window as
   * a picture when asked.
   * @param target - the target to read.
   * @param options - the element limit, a subtree to stay within, and whether to take a picture.
   * @returns what the program shows.
   */
  async observe(target: DriverTarget, options: ObserveOptions): Promise<Snapshot> {
    const helper = await this.up()
    const hwnd = this.hwndOf(target)
    const seen = readTree((await helper.call('read', { hwnd, max: Math.max(options.maxElements, 1) })).result)
    const origin = { x: seen.x, y: seen.y }
    const elements: Element[] = seen.elements.map(element => ({
      ref: element.ref,
      role: element.role,
      name: element.name,
      ...(element.value === undefined ? {} : { value: element.value }),
      states: element.states.filter(state => SHARED_STATES.has(state)).map(state => state.replace('_', '-')),
      depth: element.depth,
      ...(element.box === undefined ? {} : { box: boxOf(element.box, origin) }),
      clickable: element.clickable,
      editable: element.editable,
    }))
    const within = options.within === undefined ? elements : subtreeOf(elements, options.within)
    return {
      title: seen.title === '' ? target.id : seen.title,
      elements: within,
      truncated: seen.truncated || elements.length > within.length,
      ...(options.screenshot === true ? { image: await this.picture(target, helper) } : {}),
    }
  }

  /**
   * Clicks an element through its own action, or a position through messages
   * posted to the window.
   * @param target - the target to click in.
   * @param at - the element, the position in window pixels, or the wheel direction.
   */
  async click(target: DriverTarget, at: ClickAt): Promise<void> {
    const helper = await this.up()
    const hwnd = this.hwndOf(target)
    if (at.ref !== undefined) {
      await helper.call('invoke', { hwnd, ref: at.ref })
      return
    }
    if (at.scroll !== undefined) {
      const seen = await this.windowOf(helper, target)
      const horizontal = at.scroll === 'left' || at.scroll === 'right'
      const delta = at.scroll === 'up' ? SCROLL_NOTCHES : at.scroll === 'down' ? -SCROLL_NOTCHES : at.scroll === 'right' ? SCROLL_NOTCHES : -SCROLL_NOTCHES
      await helper.call('mouse', {
        hwnd, kind: 'wheel', x: Math.round(seen.width / 2), y: Math.round(seen.height / 2), delta,
        ...(horizontal ? { horizontal: true } : {}),
      })
      return
    }
    if (at.x === undefined || at.y === undefined) throw new AppError('unsupported', 'A click needs an element, or x and y, or scroll.')
    await helper.call('mouse', { hwnd, kind: 'down', x: Math.round(at.x), y: Math.round(at.y), button: 'left' })
    await helper.call('mouse', { hwnd, kind: 'up', x: Math.round(at.x), y: Math.round(at.y), button: 'left' })
  }

  /**
   * Types text: straight into an editable element when one is named,
   * otherwise as characters posted to the window.
   * @param target - the target to type into.
   * @param text - the text, as on a keyboard.
   * @param ref - the element whose text the input replaces.
   */
  async type(target: DriverTarget, text: string, ref: string | undefined): Promise<void> {
    const helper = await this.up()
    const hwnd = this.hwndOf(target)
    if (ref !== undefined) {
      await helper.call('setvalue', { hwnd, ref, text })
      return
    }
    await helper.call('keys', { hwnd, text })
  }

  /**
   * Presses one key or combination by posting it to the window. This route
   * is the plan's "best effort": programs that read the system's key state
   * do not see it.
   * @param target - the target to press the key on.
   * @param key - the combination, written as the tools take it: `Return`, `ctrl+s`.
   */
  async key(target: DriverTarget, key: string): Promise<void> {
    const helper = await this.up()
    const hwnd = this.hwndOf(target)
    const combo = planCombo(key)
    await helper.call('key', { hwnd, key: combo.base, ...(combo.ctrl ? { ctrl: true } : {}), ...(combo.shift ? { shift: true } : {}), ...(combo.alt ? { alt: true } : {}), ...(combo.logo ? { logo: true } : {}) })
  }

  /**
   * The program's window as a picture.
   * @param target - the target to capture.
   * @returns the PNG bytes and their size.
   */
  async frame(target: DriverTarget): Promise<Image> {
    return this.picture(target, await this.up())
  }

  /**
   * Forwards one input event of the panel's, posted to the program's window.
   * @param target - the target the event is for.
   * @param event - the pointer, wheel, or key event in window pixels.
   */
  async input(target: DriverTarget, event: InputEvent): Promise<void> {
    const helper = await this.up()
    const hwnd = this.hwndOf(target)
    switch (event.type) {
      case 'pointerMove':
        await helper.call('mouse', { hwnd, kind: 'move', x: Math.round(event.x), y: Math.round(event.y) })
        return
      case 'pointerDown':
      case 'pointerUp':
        await helper.call('mouse', { hwnd, kind: event.type === 'pointerDown' ? 'down' : 'up', x: Math.round(event.x), y: Math.round(event.y), button: event.button })
        return
      case 'wheel': {
        if (event.deltaX !== 0) {
          await helper.call('mouse', { hwnd, kind: 'wheel', x: Math.round(event.x), y: Math.round(event.y), delta: event.deltaX, horizontal: true })
        }
        if (event.deltaY !== 0) {
          // DOM WheelEvent uses positive deltaY for down; Win32 WM_MOUSEWHEEL uses positive for up.
          await helper.call('mouse', { hwnd, kind: 'wheel', x: Math.round(event.x), y: Math.round(event.y), delta: -event.deltaY })
        }
        return
      }
      case 'keyDown':
      case 'keyUp': {
        const phase = event.type === 'keyDown' ? 'down' : 'up'
        const held = modifierKey(event.key)
        if (held !== undefined) {
          await helper.call('key', { hwnd, key: held, phase })
          return
        }
        const combo = planCombo(event.key)
        await helper.call('key', {
          hwnd, key: combo.base, phase,
          ...(combo.ctrl ? { ctrl: true } : {}),
          ...(combo.shift ? { shift: true } : {}),
          ...(combo.alt ? { alt: true } : {}),
          ...(combo.logo ? { logo: true } : {}),
        })
        return
      }
    }
  }

  /**
   * Brings the program's window to the front and gives it the keyboard. This
   * is the user's Take over; no tool reaches it.
   * @param target - the target to bring forward.
   */
  async show(target: DriverTarget): Promise<void> {
    await (await this.up()).call('show', { hwnd: this.hwndOf(target) })
  }

  /**
   * Sends the program's window back behind everything, flagged again.
   * @param target - the target to send back.
   */
  async hide(target: DriverTarget): Promise<void> {
    await (await this.up()).call('hide', { hwnd: this.hwndOf(target) })
  }

  /**
   * Whether the program still has a window.
   * @param target - the target to check.
   * @returns true while the system lists a window of the program.
   */
  async alive(target: DriverTarget): Promise<boolean> {
    try {
      const helper = await this.up()
      return readWindows((await helper.call('windows', { pid: target.pid ?? 0 })).result).some(window => window.console !== true)
    } catch {
      return false
    }
  }

  /**
   * Closes the program: its windows are asked to close, and a program that
   * will not is killed.
   * @param target - the target to close.
   */
  async stop(target: DriverTarget): Promise<void> {
    const helper = await this.up()
    await helper.call('close', { pid: target.pid ?? 0 })
    this.started.delete(target.pid ?? 0)
  }

  /**
   * Runs every primitive of the helper against Notepad, once, and reports
   * one verdict per primitive. This is the maintainer's own check on a
   * Windows machine; nothing here runs on its own.
   * @returns one verdict per primitive.
   */
  async selftest(): Promise<readonly HelperVerdict[]> {
    return readVerdicts((await (await this.up()).call('selftest', {})).result)
  }

  /**
   * Closes the programs this driver started and takes the helper down.
   */
  async dispose(): Promise<void> {
    this.starting = undefined
    const helper = this.helper
    this.helper = undefined
    const started = [...this.started]
    this.started.clear()
    if (helper === undefined) return
    for (const pid of started) await helper.call('close', { pid }).catch(() => {})
    await helper.stop()
  }

  /** The helper, compiled and spawned on first use. */
  private async up(): Promise<Helper> {
    if (this.helper !== undefined) return this.helper
    /* v8 ignore next 1 -- two starts racing is the runner's serialized order; the driver tests drive one at a time. */
    if (this.starting !== undefined) return this.starting
    const started = (async () => {
      let exe: string
      try {
        exe = await compileHelper({
          home: this.options.home,
          ...(this.options.windir === undefined ? {} : { windir: this.options.windir }),
          ...(this.options.source === undefined ? {} : { source: this.options.source }),
        })
      } catch (error) {
        throw new AppError('failed', `The helper could not be compiled: ${reasons(error)}`)
      }
      return Helper.start({
        exe,
        spawn: this.options.spawn,
        timeoutMs: this.options.opTimeoutMs ?? OP_TIMEOUT_MS,
        ...(this.options.log === undefined ? {} : { log: this.options.log }),
      })
    })().then((helper) => {
      this.helper = helper
      this.starting = undefined
      return helper
    }, (error: unknown) => {
      this.starting = undefined
      throw error
    })
    this.starting = started
    return started
  }

  /** The window a target's place names, as a number the helper takes. */
  private hwndOf(target: DriverTarget): number {
    const hwnd = Number(target.place)
    if (target.place === undefined || !Number.isFinite(hwnd) || hwnd <= 0) {
      throw new AppError('gone', 'The window of the program is gone.')
    }
    return hwnd
  }

  /** The primary window of a target, fresh from the system. */
  private async windowOf(helper: Helper, target: DriverTarget): Promise<{ width: number; height: number }> {
    const windows = readWindows((await helper.call('windows', { pid: target.pid ?? 0 })).result).filter(window => window.console !== true)
    const primary = windows.find(window => window.hwnd === this.hwndOf(target)) ?? windows.find(window => window.visible) ?? windows[0]
    if (primary === undefined) throw new AppError('gone', 'The window of the program is gone.')
    return primary
  }

  /** The target's window as a picture, straight from the helper's capture. */
  private async picture(target: DriverTarget, helper: Helper): Promise<Image> {
    const taken = readCapture((await helper.call('capture', { hwnd: this.hwndOf(target) })).result)
    return {
      width: taken.width,
      height: taken.height,
      data: encodePng(taken.width, taken.height, rgbaFromBgra(taken.bgra)),
    }
  }
}

/** The elements of one subtree in document order. */
function subtreeOf(elements: readonly Element[], root: string): readonly Element[] {
  const at = elements.findIndex(element => element.ref === root)
  if (at < 0) return elements
  /* v8 ignore next 1 -- the root of a subtree always exists when the walk found it. */
  const depth = elements[at]?.depth ?? 0
  return elements.filter((element, index) => index === at || (index > at && element.depth > depth))
}

/** Turns a box in screen pixels into one in window pixels. */
function boxOf(box: readonly [number, number, number, number], origin: { x: number; y: number }): Box {
  return { x: box[0] - origin.x, y: box[1] - origin.y, width: box[2], height: box[3] }
}

/** A pause of a few milliseconds. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * The drivers of this machine: on Windows, background windows through the
 * machine's own helper.
 * @param options - what the helper needs from the host.
 * @returns the table with the program driver of this machine, empty elsewhere.
 */
export function windowsDrivers(options: WindowsDriverOptions): DriverTable {
  /* v8 ignore next 1 -- this machine is Linux; only the empty table runs here. */
  if (process.platform !== 'win32') return {}
  /* v8 ignore next 3 -- this machine is Linux; the Windows table is the other wiring. */
  return {
    app: () => Promise.resolve(new WindowsAppDriver(options)),
  }
}
