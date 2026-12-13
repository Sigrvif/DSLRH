/**
 * The web driver: the model's pages are background tabs of the bundled
 * browser, spoken to over WebDriver BiDi. A tab is created with `background:
 * true` beside the tab the user is reading, so nothing the model navigates,
 * types, or clicks moves the user's tab, takes its focus, or reaches the
 * browser's own controls. Reading runs as a small script in the page, acting
 * runs through the page's own elements, and the only route to the front is
 * the user's Show tab. When the launcher started the browser with a
 * debugging port, the driver attaches to that browser — the tabs are the
 * user's own to click; otherwise the driver runs its own headless one.
 * @module
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { AppError, reasons } from '../error.ts'
import type { Driver, DriverTarget } from '../driver.ts'
import { pngSize } from '../png.ts'
import type { ClickAt, Image, InputEvent, ObserveOptions, Snapshot, StartSpec } from '../types.ts'
import { BiDi, BiDiError } from './bidi.ts'
import { outlineScript, readOutline } from './outline.ts'

/** How long a browser may take to speak BiDi by default (ms). */
const CONNECT_TIMEOUT_MS = 30_000

/** How long one protocol call may take by default (ms). */
const OP_TIMEOUT_MS = 30_000

/** The file the launcher writes with the port its browser listens on. */
const PORT_FILE = 'browser-port'

/** The file that asks the launcher for a debugging port at its next start. */
const PORT_REQUEST = 'browser-port.requested'

/** How far one wheel action scrolls a page, in pixels. */
const SCROLL_NOTCHES = 360

/** The keys a name may stand for, as the protocol's normalized values. */
const KEY_VALUES: Readonly<Record<string, string>> = {
  Return: '\uE007', Enter: '\uE007', Tab: '\uE004', Escape: '\uE00C', Backspace: '\uE003', Delete: '\uE017',
  Insert: '\uE016', Home: '\uE011', End: '\uE010', PageUp: '\uE00E', PageDown: '\uE00F',
  ArrowLeft: '\uE012', Left: '\uE012', ArrowUp: '\uE013', Up: '\uE013', ArrowRight: '\uE014', Right: '\uE014', ArrowDown: '\uE015', Down: '\uE015', Space: '\uE00D',
}

/** The modifiers, as the protocol's normalized values. */
const MODIFIER_VALUES: Readonly<Record<string, string>> = {
  ctrl: '\uE009', control: '\uE009', shift: '\uE008', alt: '\uE00A', logo: '\uE03D', meta: '\uE03D', super: '\uE03D', win: '\uE03D',
}

/** What the driver needs from its host. */
export interface WebDriverOptions {
  /** Where the browser's runtime places live (the harness home's `app-runner` place). */
  readonly home: string
  /** Spawns the browser when no browser of the launcher's is listening. */
  readonly spawn: (spec: SubprocessSpawnSpec) => SubprocessHandle
  /** Receives what goes wrong while the browser runs. */
  readonly log?: (line: string) => void
  /** The browser executable; the archive's bundled one when left out. Tests name one. */
  readonly browserPath?: string
  /** How long a browser may take to speak BiDi (ms); tests shorten this. */
  readonly connectTimeoutMs?: number
  /** How long one protocol call may take (ms); tests shorten this. */
  readonly opTimeoutMs?: number
}

/**
 * Reads a port the launcher left for its browser.
 * @param home - the app-runner home.
 * @returns the port number, or nothing when the launcher wrote none.
 */
export function portFromLauncher(home: string): number | undefined {
  try {
    const port = Number.parseInt(readFileSync(join(home, PORT_FILE), 'utf8').trim(), 10)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined
  } catch {
    return undefined
  }
}

/**
 * Asks the launcher, at its next start, to open its browser with a debugging
 * port. Read-only homes are tolerated: the pages then run in the driver's
 * own headless browser.
 * @param home - the app-runner home.
 * @returns whether the request could be written.
 */
export function requestLauncherPort(home: string): boolean {
  try {
    mkdirSync(home, { recursive: true })
    writeMarker(join(home, PORT_REQUEST))
    return true
  } catch {
    return false
  }
}

/** Writes the marker file: empty, a name is all it takes. */
function writeMarker(path: string): void {
  writeFileSync(path, '')
}

/**
 * The archive's bundled browser, expected next to the bundled Node.
 * @param execPath - the harness's own executable path.
 * @returns the browser executable's path, or nothing when this build carries none.
 */
export function bundledBrowserPath(execPath: string): string | undefined {
  /* v8 ignore next 3 -- this machine is Linux; the Windows path is the other spelling. */
  const browser = process.platform === 'win32'
    ? join(execPath, '..', '..', '..', 'browser', 'librewolf', 'LibreWolf', 'librewolf.exe')
    : join(execPath, '..', '..', '..', 'browser', 'librewolf', 'AppRun')
  return existsSync(browser) ? browser : undefined
}

/**
 * A port that is free right now, for the browser to be asked to listen on.
 * The window between the probe and the browser's bind is small and best
 * effort; a collision fails the start with a readable error.
 * @returns the port number.
 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('listening', () => {
      const address = probe.address()
      probe.close(() => {
        /* v8 ignore next 1 -- a loopback listener always names its port. */
        if (address !== null && typeof address === 'object') resolve(address.port)
        else reject(new Error('the system named no port for the browser'))
      })
    })
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1')
  })
}

/** The key a combination names, as the protocol spells it. */
function keyValue(name: string): string {
  if (name.length === 1) return name
  const known = KEY_VALUES[name]
  if (known !== undefined) return known
  if (/^F([1-9]|1[0-2])$/.test(name)) return String.fromCodePoint(0xe031 + Number(name.slice(1)) - 1)
  throw new AppError('unsupported', `${JSON.stringify(name)} is not a key this route can send.`)
}

/** A key combination, as the tools write it, split for the protocol. */
function planCombo(key: string): { modifiers: string[]; base: string } {
  const parts = key.length > 1 ? key.split('+') : [key]
  const modifiers: string[] = []
  for (const part of parts.slice(0, -1)) {
    const value = MODIFIER_VALUES[part.toLowerCase()]
    if (value === undefined) throw new AppError('unsupported', `${JSON.stringify(part)} is not a key or a modifier this build can send.`)
    modifiers.push(value)
  }
  /* v8 ignore next 1 -- a split never leaves no part behind. */
  const last = parts[parts.length - 1] ?? ''
  // A modifier named alone is held on its own, not as a base key of itself.
  if (parts.length === 1 && MODIFIER_VALUES[last.toLowerCase()] !== undefined) {
    return { modifiers: [], base: MODIFIER_VALUES[last.toLowerCase()] as string }
  }
  return { modifiers, base: keyValue(last) }
}

/**
 * The driver of the host's pages. One connection to one browser; every
 * target is one tab of it, opened in the background and closed by
 * `app_stop`, the panel's Stop, the session's end, or the host's.
 */
export class WebPageDriver implements Driver {
  readonly kind = 'page' as const
  /** The tabs are the browser's own; the panel's Show tab brings one forward. */
  readonly canShow = true

  private bidi: BiDi | undefined
  private starting: Promise<BiDi> | undefined
  /** The browser this driver spawned, when it did; a launcher's browser is left alone. */
  private browser: SubprocessHandle | undefined
  /** The tabs this driver opened and has not closed. */
  private readonly tabs = new Set<string>()

  constructor(private readonly options: WebDriverOptions) {}

  /**
   * Opens a page in a new background tab of the browser.
   * @param spec - the address, and nothing else: a page driver runs no program.
   * @returns the target the later calls address.
   */
  async start(spec: StartSpec): Promise<DriverTarget> {
    if (spec.command !== undefined) throw new AppError('unsupported', 'A page is opened by its address; programs run through a program driver.')
    if (spec.url === undefined || spec.url.length === 0) throw new AppError('unsupported', 'A page needs a url.')
    const bidi = await this.up()
    const tree = await bidi.send('browsingContext.getTree')
    const contexts = Array.isArray(tree['contexts']) ? tree['contexts'] as unknown[] : []
    const anchor = contexts.length > 0 && contexts[0] !== null && typeof contexts[0] === 'object'
      ? (contexts[0] as Record<string, unknown>)['context']
      : undefined
    const created = await bidi.send('browsingContext.create', {
      type: 'tab',
      background: true,
      ...(typeof anchor === 'string' ? { referenceContext: anchor } : {}),
    })
    const context = created['context']
    if (typeof context !== 'string') throw new AppError('failed', 'The browser named no tab for the page.')
    this.tabs.add(context)
    try {
      await bidi.send('browsingContext.navigate', { context, url: spec.url, wait: 'complete' }, this.timeout)
    } catch (error) {
      await this.abandon(context)
      throw new AppError('failed', `Could not open ${JSON.stringify(spec.url)}: ${reasons(error)}`)
    }
    const size = await this.pageSize(bidi, context)
    return { id: context, place: context, ...size }
  }

  /**
   * Loads a page in the target's tab.
   * @param target - the tab to navigate.
   * @param url - the address to load.
   */
  async go(target: DriverTarget, url: string): Promise<void> {
    const bidi = await this.up()
    try {
      await bidi.send('browsingContext.navigate', { context: this.contextOf(target), url, wait: 'complete' }, this.timeout)
    } catch (error) {
      throw new AppError('failed', `Could not open ${JSON.stringify(url)}: ${reasons(error)}`)
    }
  }

  /**
   * Reads the page: its outline, and the whole page as a picture when asked.
   * @param target - the tab to read.
   * @param options - the element limit, a subtree to stay within, and whether to take a picture.
   * @returns what the page shows.
   */
  async observe(target: DriverTarget, options: ObserveOptions): Promise<Snapshot> {
    const bidi = await this.up()
    const context = this.contextOf(target)
    const raw = await bidi.evaluate(context, outlineScript(Math.max(options.maxElements, 1)), this.timeout)
    let outline: ReturnType<typeof readOutline>
    try {
      outline = readOutline(raw)
    } catch (error) {
      throw new AppError('gone', `The page cannot be read any more (${reasons(error)}).`)
    }
    const within = options.within === undefined ? outline.elements : subtreeOf(outline.elements, options.within)
    return {
      title: outline.title === '' ? target.id : outline.title,
      location: outline.location,
      elements: within.map(pageElement),
      truncated: outline.truncated || outline.elements.length > within.length,
      ...(options.screenshot === true ? { image: await this.picture(bidi, context) } : {}),
    }
  }

  /**
   * Clicks an element through the page's own script route, a position by the
   * element under it, or the page itself by scrolling.
   * @param target - the tab to click in.
   * @param at - the element, the position in page pixels, or the scroll direction.
   */
  async click(target: DriverTarget, at: ClickAt): Promise<void> {
    const bidi = await this.up()
    const context = this.contextOf(target)
    if (at.ref !== undefined) {
      await this.script(bidi, context, clickByRef(at.ref))
      return
    }
    if (at.scroll !== undefined) {
      const to = at.scroll === 'down' ? { top: SCROLL_NOTCHES } : at.scroll === 'up' ? { top: -SCROLL_NOTCHES } : at.scroll === 'right' ? { left: SCROLL_NOTCHES } : { left: -SCROLL_NOTCHES }
      await bidi.evaluate(context, `window.scrollBy(${JSON.stringify(to)})`, this.timeout)
      return
    }
    if (at.x === undefined || at.y === undefined) throw new AppError('unsupported', 'A click needs an element, or x and y, or scroll.')
    await this.script(bidi, context, clickAtPoint(Math.round(at.x), Math.round(at.y)))
  }

  /**
   * Types text: straight into an editable element when one is named,
   * otherwise as key events to the tab.
   * @param target - the tab to type into.
   * @param text - the text, as on a keyboard.
   * @param ref - the element whose text the input replaces.
   */
  async type(target: DriverTarget, text: string, ref: string | undefined): Promise<void> {
    const bidi = await this.up()
    const context = this.contextOf(target)
    if (ref !== undefined) {
      await this.script(bidi, context, replaceText(ref, text))
      return
    }
    const steps = Array.from(text).flatMap(char => [{ type: 'keyDown' as const, value: char }, { type: 'keyUp' as const, value: char }])
    await this.press(bidi, context, steps)
  }

  /**
   * Presses one key or combination on the tab, through the protocol's own
   * input route, which a background tab receives without the browser's own
   * shortcuts ever hearing of it.
   * @param target - the tab to press the key on.
   * @param key - the combination, written as the tools take it: `Return`, `ctrl+s`.
   */
  async key(target: DriverTarget, key: string): Promise<void> {
    const bidi = await this.up()
    const combo = planCombo(key)
    await this.press(bidi, this.contextOf(target), [
      ...combo.modifiers.map(value => ({ type: 'keyDown' as const, value })),
      { type: 'keyDown' as const, value: combo.base },
      { type: 'keyUp' as const, value: combo.base },
      ...[...combo.modifiers].reverse().map(value => ({ type: 'keyUp' as const, value })),
    ])
  }

  /**
   * The page, whole, as a picture.
   * @param target - the tab to capture.
   * @returns the PNG bytes and their size.
   */
  async frame(target: DriverTarget): Promise<Image> {
    return this.picture(await this.up(), this.contextOf(target))
  }

  /**
   * Forwards one input event of the panel's. A background tab takes no
   * system pointer, so the pointer and the wheel go through the page's own
   * events, and keys through the protocol's input route.
   * @param target - the tab the event is for.
   * @param event - the pointer, wheel, or key event in page pixels.
   */
  async input(target: DriverTarget, event: InputEvent): Promise<void> {
    const bidi = await this.up()
    const context = this.contextOf(target)
    switch (event.type) {
      case 'pointerMove':
        await this.script(bidi, context, pointEvent('mousemove', event.x, event.y, -1, false))
        return
      case 'pointerDown':
      case 'pointerUp':
        await this.script(bidi, context, pointEvent(event.type === 'pointerDown' ? 'mousedown' : 'mouseup', event.x, event.y, event.button === 'middle' ? 1 : event.button === 'right' ? 2 : 0, event.type === 'pointerDown'))
        return
      case 'wheel':
        await bidi.evaluate(context, `window.scrollBy(${JSON.stringify({ left: event.deltaX, top: event.deltaY })})`, this.timeout)
        return
      case 'keyDown':
      case 'keyUp': {
        const combo = planCombo(event.key)
        const steps: { type: 'keyDown' | 'keyUp'; value: string }[] = []
        if (event.type === 'keyDown') {
          for (const value of combo.modifiers) steps.push({ type: 'keyDown', value })
          steps.push({ type: 'keyDown', value: combo.base })
        } else {
          steps.push({ type: 'keyUp', value: combo.base })
          for (const value of [...combo.modifiers].reverse()) steps.push({ type: 'keyUp', value })
        }
        await this.press(bidi, context, steps)
        return
      }
    }
  }

  /**
   * Brings the tab to the front of its browser window. This is the user's
   * Show tab; no tool reaches it.
   * @param target - the tab to bring forward.
   */
  async show(target: DriverTarget): Promise<void> {
    await (await this.up()).send('browsingContext.activate', { context: this.contextOf(target) }, this.timeout)
  }

  /**
   * Whether the tab still exists in the browser.
   * @param target - the tab to check.
   * @returns true while the browser lists the tab.
   */
  async alive(target: DriverTarget): Promise<boolean> {
    try {
      const bidi = await this.up()
      const tree = await bidi.send('browsingContext.getTree')
      const contexts = Array.isArray(tree['contexts']) ? tree['contexts'] as unknown[] : []
      return contexts.some(one => one !== null && typeof one === 'object' && (one as Record<string, unknown>)['context'] === target.id)
    } catch {
      /* v8 ignore next 1 -- a browser that cannot be asked has no windows. */
      return false
    }
  }

  /**
   * Closes the tab.
   * @param target - the tab to close.
   */
  async stop(target: DriverTarget): Promise<void> {
    const bidi = await this.up()
    await bidi.send('browsingContext.close', { context: this.contextOf(target) }, this.timeout)
    this.tabs.delete(target.id)
  }

  /**
   * Closes the tabs this driver opened, ends its session, and takes down a
   * browser it spawned itself. A browser of the launcher's keeps running.
   */
  async dispose(): Promise<void> {
    this.starting = undefined
    const bidi = this.bidi
    this.bidi = undefined
    const tabs = [...this.tabs]
    this.tabs.clear()
    if (bidi === undefined) {
      this.browser?.terminate()
      this.browser = undefined
      return
    }
    for (const context of tabs) await bidi.send('browsingContext.close', { context }, 5_000).catch(() => {})
    await bidi.send('session.end', {}, 5_000).catch(() => {})
    await bidi.close()
    const browser = this.browser
    this.browser = undefined
    browser?.terminate()
  }

  /** The connection to the browser: the launcher's when it left a port, the driver's own headless one otherwise. */
  private async up(): Promise<BiDi> {
    if (this.bidi !== undefined && this.bidi.dead === undefined) return this.bidi
    /* v8 ignore next 1 -- two starts racing is the runner's serialized order; the driver tests drive one at a time. */
    if (this.starting !== undefined) return this.starting
    const started = this.open().then((bidi) => {
      this.bidi = bidi
      this.starting = undefined
      return bidi
    }, (error: unknown) => {
      this.starting = undefined
      throw error
    })
    this.starting = started
    return started
  }

  /** Attaches to a listening browser, or spawns a headless one and attaches to that. */
  private async open(): Promise<BiDi> {
    const timeout = this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    const launcherPort = portFromLauncher(this.options.home)
    if (launcherPort !== undefined) {
      try {
        return await this.ready(`ws://127.0.0.1:${launcherPort}/session`, timeout)
      } catch (error) {
        this.options.log?.(`app-runner: the launcher's browser is not answering on port ${launcherPort} (${reasons(error)}); running a headless one instead.`)
      }
    }
    const exe = this.options.browserPath ?? bundledBrowserPath(process.execPath)
    if (exe === undefined) {
      throw new AppError('unavailable', 'No browser was found in this build, and the launcher left no port to attach to.')
    }
    const port = await freePort()
    const profile = join(this.options.home, 'browser-driver')
    mkdirSync(profile, { recursive: true })
    const handle = this.options.spawn({
      argv: [exe, '-no-remote', '-profile', profile, '-headless', '--remote-debugging-port', String(port), 'about:blank'],
      cwd: this.options.home,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8000 }, stderr: { maxBytes: 8000 } },
      graceMs: 1000,
    })
    this.browser = handle
    const said = await this.awaitListening(handle, timeout)
    try {
      return await this.ready(`ws://127.0.0.1:${said}/session`, timeout)
    } catch (error) {
      handle.terminate()
      this.browser = undefined
      throw new AppError('failed', `The browser started but refused the debugging connection: ${reasons(error)}`)
    }
  }

  /** Opens a session on a fresh connection. */
  private async ready(url: string, timeoutMs: number): Promise<BiDi> {
    const bidi = await BiDi.connect(url, timeoutMs)
    await bidi.send('session.new', { capabilities: {} }, timeoutMs)
    return bidi
  }

  /** Waits for the browser to name its debugging port, and returns that port. */
  private async awaitListening(handle: SubprocessHandle, timeoutMs: number): Promise<number> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      for (const reader of [handle.collected.stdout, handle.collected.stderr]) {
        /* v8 ignore next 3 -- the pipes are always collected here; the arms are the provider's own contract. */
        const said = reader?.readFrom(0).text ?? ''
        const found = said.match(/listening on ws:\/\/127\.0\.0\.1:(\d+)/)
        if (found !== null) return Number(found[1])
      }
      if (Date.now() >= deadline) {
        handle.terminate()
        this.browser = undefined
        throw new AppError('failed', 'The browser started but never reported a debugging port.')
      }
      /* v8 ignore next 6 -- the race covers a spawner that rejects and one that keeps running; the rig exercises both ends. */
      let outcome: { exitCode: number | null; signal: NodeJS.Signals | null } | 'running'
      try {
        outcome = await Promise.race([handle.done, new Promise<'running'>((resolve) => { setTimeout(() => { resolve('running') }, 200) })])
      } catch {
        /* v8 ignore next 1 -- a spawner that refuses the start has no exit code to name. */
        outcome = { exitCode: null, signal: null }
      }
      if (outcome !== 'running') {
        this.browser = undefined
        throw new AppError('failed', `The browser exited before it was ready (code ${outcome.exitCode}).`)
      }
    }
  }

  /** How long one protocol call may take. */
  private get timeout(): number {
    return this.options.opTimeoutMs ?? OP_TIMEOUT_MS
  }

  /** The browsing context a target names. */
  private contextOf(target: DriverTarget): string {
    if (target.place === undefined || target.place.length === 0) throw new AppError('gone', 'The tab of the page is gone.')
    return target.place
  }

  /** Runs one page script, and turns its answers into the driver's words. */
  private async script(bidi: BiDi, context: string, expression: string): Promise<void> {
    let answer: unknown
    try {
      answer = await bidi.evaluate(context, expression, this.timeout)
    } catch (error) {
      throw new AppError('failed', `The page refused the action: ${reasons(error)}`)
    }
    if (answer === 'gone') throw new AppError('gone', 'The element is not on the page any more.')
    if (answer === 'no text') throw new AppError('unsupported', 'The element takes no text of its own.')
    if (answer !== 'ok') throw new AppError('failed', 'The page did not do the action.')
  }

  /** One key route: the steps, in the order a hand would make them. */
  private async press(bidi: BiDi, context: string, steps: readonly { type: 'keyDown' | 'keyUp'; value: string }[]): Promise<void> {
    try {
      await bidi.send('input.performActions', { context, actions: [{ type: 'key', id: 'dsh-keyboard', actions: [...steps] }] }, this.timeout)
    } catch (error) {
      if (error instanceof BiDiError && error.code === 'timeout') throw error
      throw new AppError('failed', `The page did not take the keys: ${reasons(error)}`)
    }
  }

  /** Asks the page for its full size, in pixels. */
  private async pageSize(bidi: BiDi, context: string): Promise<{ width: number; height: number }> {
    const size = await bidi.evaluate(context, 'JSON.stringify([document.documentElement.scrollWidth, document.documentElement.scrollHeight])', 10_000)
    const [width, height] = typeof size === 'string' ? JSON.parse(size) as unknown[] : []
    return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0
      ? { width, height }
      : { width: 1280, height: 800 }
  }

  /** The page as a picture, and its size read out of the picture itself. */
  private async picture(bidi: BiDi, context: string): Promise<Image> {
    let data: unknown
    try {
      const taken = await bidi.send('browsingContext.captureScreenshot', { context, origin: 'document' }, this.timeout)
      data = taken['data']
    } catch (error) {
      throw new AppError('failed', `Could not take the page's picture: ${reasons(error)}`)
    }
    if (typeof data !== 'string') throw new AppError('failed', 'The browser returned no picture.')
    const png = Buffer.from(data, 'base64')
    const { width, height } = pngSize(png)
    return { width, height, data: png }
  }

  /** Drops a tab the start could not finish opening. */
  private async abandon(context: string): Promise<void> {
    this.tabs.delete(context)
    await this.bidi?.send('browsingContext.close', { context }, 5_000).catch(() => {})
  }
}

/** One element of the outline, as the observation carries it. */
function pageElement(element: { ref: string; role: string; name: string; value?: string; states: readonly string[]; depth: number; box?: readonly [number, number, number, number]; clickable: boolean; editable: boolean }): import('../types.ts').Element {
  return {
    ref: element.ref,
    role: element.role,
    name: element.name,
    ...(element.value === undefined ? {} : { value: element.value }),
    states: element.states,
    depth: element.depth,
    ...(element.box === undefined ? {} : { box: { x: element.box[0], y: element.box[1], width: element.box[2], height: element.box[3] } }),
    clickable: element.clickable,
    editable: element.editable,
  }
}

/** The elements of one subtree in document order. */
function subtreeOf<T extends { ref: string; depth: number }>(elements: readonly T[], root: string): readonly T[] {
  const at = elements.findIndex(element => element.ref === root)
  if (at < 0) return elements
  /* v8 ignore next 1 -- the root of a subtree always exists when the walk found it. */
  const depth = elements[at]?.depth ?? 0
  return elements.filter((element, index) => index === at || (index > at && element.depth > depth))
}

/** Clicks an element the outline tagged. */
function clickByRef(ref: string): string {
  return `(element => { if (element === null) return 'gone'; element.click(); return 'ok' })(document.querySelector('[data-dsh=${JSON.stringify(ref)}]'))`
}

/** Clicks whatever the page shows at a position, counted from the page's own origin. */
function clickAtPoint(x: number, y: number): string {
  return `(element => { if (element === null) return 'gone'; element.click(); return 'ok' })(document.elementFromPoint(${JSON.stringify(x)} - window.scrollX, ${JSON.stringify(y)} - window.scrollY))`
}

/** Replaces an element's text, the way the page's own framework hears it. */
function replaceText(ref: string, text: string): string {
  const value = JSON.stringify(text)
  return `(element => {
    if (element === null) return 'gone'
    if (element.isContentEditable) { element.textContent = ${value} }
    else {
      const proto = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')
      if (setter === undefined || setter.set === undefined) return 'no text'
      setter.set.call(element, ${value})
    }
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return 'ok'
  })(document.querySelector('[data-dsh=${JSON.stringify(ref)}]'))`
}

/** Dispatches one pointer event through the page, at a position in page pixels. */
function pointEvent(kind: string, x: number, y: number, button: number, pressed: boolean): string {
  return `(element => { if (element === null) return 'gone'; element.dispatchEvent(new MouseEvent(${JSON.stringify(kind)}, { bubbles: true, cancelable: true, clientX: ${JSON.stringify(x)} - window.scrollX, clientY: ${JSON.stringify(y)} - window.scrollY, button: ${JSON.stringify(button)}, buttons: ${JSON.stringify(pressed ? 1 : 0)} })); return 'ok' })(document.elementFromPoint(${JSON.stringify(x)} - window.scrollX, ${JSON.stringify(y)} - window.scrollY))`
}

/**
 * The drivers of this machine: on any platform with a browser, pages in
 * background tabs.
 * @param options - what the browser needs from the host.
 * @returns the table with the page driver, empty when the settings turn the browser off.
 */
export function webDrivers(options: WebDriverOptions): { page: () => Promise<Driver> } {
  return {
    page: () => Promise.resolve(new WebPageDriver(options)),
  }
}
