/**
 * Targets per session, one operation at a time per target, the action log, and
 * the check that an element number still means what the model saw.
 * @module
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Driver, DriverTable, DriverTarget } from './driver.ts'
import { AppError, StaleError } from './error.ts'
import { clip, describe, sameElement } from './observe.ts'
import type { ClickAt, Element, Image, InputEvent, AppsLogEntry, Observation, Snapshot, StartSpec, AppsStatus, AppsTarget } from './types.ts'

type TargetKind = 'app' | 'page'

/** Most lines one session's action log keeps. */
export const LOG_LIMIT = 200

/** What the model asked of a target; how a failure, and a closed app, name it. */
type Action = 'look' | 'click' | 'type' | 'key' | 'go'

const WORDS: Record<Action, { readonly verb: string; readonly noun: string }> = {
  look: { verb: 'look at', noun: 'look' },
  click: { verb: 'click in', noun: 'click' },
  type: { verb: 'type into', noun: 'typing' },
  key: { verb: 'send a key to', noun: 'key press' },
  go: { verb: 'load a page in', noun: 'page load' },
}

/** Longest name given to a target. */
const MAX_NAME = 40

const APPS_UNAVAILABLE = 'Running programs is not available on this system.'
const PAGES_UNAVAILABLE = 'Opening web pages is not available: the browser cannot be driven.'

/** What the model narrowed a target's view to. */
interface Scope {
  readonly ref: string
  readonly label: string
}

interface Target {
  readonly name: string
  readonly driver: Driver
  readonly handle: DriverTarget
  /** What later observations are narrowed to, until the next look without `element`. */
  scope: Scope | undefined
  /** What the model saw last. */
  last: Observation
  /** Tail of the chain of this target's operations. */
  queue: Promise<unknown>
}

interface Session {
  /** The driver that runs this session's programs, created with the first one. */
  app: Driver | undefined
  readonly targets: Map<string, Target>
  readonly log: AppsLogEntry[]
  /** Tail of the chain of this session's start and stop operations. */
  queue: Promise<unknown>
}

/**
 * What the runner needs: the drivers of its build, the element limit, and who is told of a change.
 */
export interface AppRunnerOptions {
  /** The drivers this build can create, by the kind of target they start. */
  readonly drivers: DriverTable
  /** The most elements one observation lists. */
  readonly maxElements: () => number
  /** Clock of the action log, in milliseconds since the epoch. */
  readonly now?: () => number
  /** Called after a session's targets or action log changed. */
  readonly changed?: (owner: SessionId) => void
}

/**
 * What one look may narrow its list to, or add to it.
 */
export interface LookOptions {
  /** List only what is inside the element with this number. */
  readonly element?: number
  /** Include an image of the target. */
  readonly screenshot?: boolean
}

/**
 * Where one click goes: an element's number, a position in the window, or a direction to scroll in.
 */
export interface ClickOptions {
  readonly element?: number
  readonly x?: number
  readonly y?: number
  readonly scroll?: 'up' | 'down' | 'left' | 'right'
}

/** What a target is called when the model gives no name; undefined when there is nothing to name it by. */
function fallbackName(spec: StartSpec): string | undefined {
  const { command, url } = spec
  if (url !== undefined) {
    try {
      return new URL(url).hostname || 'page'
    } catch {
      return 'page'
    }
  }
  // No program is named by an empty command. Everything up to its last separator is the program's path,
  // and `.exe` says nothing about its name.
  if (command === undefined || command === '') return undefined
  return command.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '') || 'app'
}

function uniqueName(session: Session, wanted: string): string {
  const base = clip(wanted, MAX_NAME) || 'app'
  const taken = (name: string): boolean => [...session.targets.keys()].some(key => key.toLowerCase() === name.toLowerCase())
  if (!taken(base)) return base
  for (let count = 2; count < 100; count++) {
    const name = `${base} ${count}`
    if (!taken(name)) return name
  }
  throw new AppError('failed', `Too many apps are already named ${JSON.stringify(base)}.`)
}

function describeClick(at: ClickAt, index: number | undefined): string {
  if (at.scroll !== undefined) return `scroll ${at.scroll}`
  if (at.ref !== undefined) return `click [${index}]`
  return `click ${at.x},${at.y}`
}

/**
 * The targets of every session and the order of operations on them. The model
 * reaches a target by the name `start` gave it; an element by the number of its
 * last observation.
 */
export class AppRunner {
  private readonly options: AppRunnerOptions
  private readonly sessions: Map<SessionId, Session>
  private readonly now: () => number
  private page: Driver | undefined
  private pageStarting: Promise<Driver> | undefined
  private disposed = false

  constructor(options: AppRunnerOptions) {
    this.options = options
    this.sessions = new Map()
    this.now = options.now ?? Date.now
  }

  /**
   * Starts a program or opens a page, and returns how it looks right after.
   * @param owner - the session the target belongs to.
   * @param spec - the program or page to start, and the name to give it.
   * @returns the name the target got, and its first observation.
   */
  async start(owner: SessionId, spec: StartSpec): Promise<{ name: string; observation: Observation }> {
    this.assertLive()
    const kind: TargetKind = spec.url === undefined ? 'app' : 'page'
    const fallback = fallbackName(spec)
    if (fallback === undefined) throw new AppError('unsupported', 'app_start needs command or url.')
    const session = this.session(owner)
    return this.locked(session, async () => {
      // A release that was queued first closed this session; nothing may run on it again.
      if (this.sessions.get(owner) !== session) throw new AppError('unavailable', 'The session that asked for this app is closed.')
      this.assertLive()
      const driver = await this.driver(session, kind).catch((error: unknown) => {
        throw AppError.from(error, kind === 'app' ? 'start the desktop' : 'start the browser')
      })
      const name = uniqueName(session, spec.name ?? fallback)
      const what = JSON.stringify(spec.command ?? spec.url)
      const action = `start ${what}`
      let handle: DriverTarget
      try {
        handle = await driver.start(spec)
      } catch (error) {
        this.record(owner, name, action, true)
        throw AppError.from(error, action)
      }
      const target: Target = {
        name, driver, handle, scope: undefined,
        last: { seq: 0, app: name, kind: driver.kind, title: '', elements: [], truncated: false },
        queue: Promise.resolve(),
      }
      session.targets.set(name, target)
      try {
        const observation = await this.observe(target, {})
        this.record(owner, name, action, false)
        return { name, observation }
      } catch (error) {
        // A program nobody can read is closed again, so nothing runs unowned.
        session.targets.delete(name)
        this.record(owner, name, action, true)
        await driver.stop(handle).catch(() => undefined)
        throw AppError.from(error, `read ${name} after starting it`)
      }
    })
  }

  /**
   * Shows the target as it is now; narrowed to one element, or with an image, on request.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   * @param options - the element to narrow the look to, and whether to include an image.
   * @returns the observation.
   */
  async look(owner: SessionId, app: string, options: LookOptions = {}): Promise<Observation> {
    this.assertLive()
    const { name, target } = this.find(owner, app)
    return this.attempt(owner, name, target, 'look', async () => {
      let scope: Scope | undefined
      if (options.element !== undefined) {
        const element = this.numbered(target, options.element)
        scope = { ref: element.ref, label: `[${options.element}] ${describe(element)}` }
      }
      target.scope = scope
      const observation = await this.observe(target, options)
      return { observation, action: `look${scope === undefined ? '' : ` inside [${options.element}]`}${options.screenshot === true ? ' with screenshot' : ''}` }
    })
  }

  /**
   * Clicks an element or a position, or scrolls.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   * @param at - the element's number, the position in window pixels, or the direction to scroll in.
   * @returns the observation after the click.
   */
  async click(owner: SessionId, app: string, at: ClickOptions): Promise<Observation> {
    this.assertLive()
    const { name, target } = this.find(owner, app)
    return this.attempt(owner, name, target, 'click', async () => {
      let click: ClickAt
      if (at.element !== undefined) click = { ref: (await this.resolve(target, at.element)).ref }
      else if (at.scroll !== undefined) click = { scroll: at.scroll }
      else if (at.x !== undefined && at.y !== undefined) click = { x: at.x, y: at.y }
      else throw new AppError('unsupported', 'app_click needs element, or x and y, or scroll.')
      await target.driver.click(target.handle, click)
      return { observation: await this.observe(target, {}), action: describeClick(click, at.element) }
    })
  }

  /**
   * Types text, into the focused element or in place of the text of one element.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   * @param text - what to type, as on a keyboard.
   * @param element - the number of the editable element whose content the text replaces; the focused element when left out.
   * @returns the observation after the typing.
   */
  async type(owner: SessionId, app: string, text: string, element?: number): Promise<Observation> {
    this.assertLive()
    const { name, target } = this.find(owner, app)
    return this.attempt(owner, name, target, 'type', async () => {
      const ref = element === undefined ? undefined : (await this.resolve(target, element)).ref
      await target.driver.type(target.handle, text, ref)
      return { observation: await this.observe(target, {}), action: `type ${JSON.stringify(clip(text, 60))}${element === undefined ? '' : ` into [${element}]`}` }
    })
  }

  /**
   * Presses one key or key combination.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   * @param key - the key or combination, as the tools take it: `Return`, `ctrl+s`.
   * @returns the observation after the key press.
   */
  async key(owner: SessionId, app: string, key: string): Promise<Observation> {
    this.assertLive()
    const { name, target } = this.find(owner, app)
    return this.attempt(owner, name, target, 'key', async () => {
      await target.driver.key(target.handle, key)
      return { observation: await this.observe(target, {}), action: `key ${key}` }
    })
  }

  /**
   * Loads a page in the target's tab.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   * @param url - the address to load.
   * @returns the observation after the page loaded.
   */
  async go(owner: SessionId, app: string, url: string): Promise<Observation> {
    this.assertLive()
    const { name, target } = this.find(owner, app)
    return this.attempt(owner, name, target, 'go', async () => {
      if (target.driver.go === undefined) {
        throw new AppError('unsupported', 'app_go needs a web page. Start a web page with app_start { url }; a browser launched as a program is not a page target.')
      }
      await target.driver.go(target.handle, url)
      return { observation: await this.observe(target, {}), action: `go ${JSON.stringify(clip(url, 80))}` }
    })
  }

  /**
   * Closes the target and the program behind it.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   */
  async stop(owner: SessionId, app: string): Promise<void> {
    this.assertLive()
    const { session, name, target } = this.find(owner, app)
    await this.exclusive(target, async () => {
      session.targets.delete(name)
      try {
        await target.driver.stop(target.handle)
        this.record(owner, name, 'stop', false)
      } catch (error) {
        this.record(owner, name, 'stop', true)
        throw AppError.from(error, `close ${name}`)
      }
    })
  }

  /**
   * The target's window as an image as it is now; without a name, the first target of the session.
   * @param owner - the session the target belongs to.
   * @param app - the name of the target to capture; the session's first target when left out.
   * @returns the window as PNG bytes, with its size in pixels.
   */
  async frame(owner: SessionId, app?: string): Promise<Image> {
    const { target } = app === undefined ? this.first(owner) : this.find(owner, app)
    try {
      return await target.driver.frame(target.handle)
    } catch (error) {
      throw AppError.from(error, `capture ${target.name}`)
    }
  }

  /**
   * Brings the target to the user, because the user asked for it in the panel.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   */
  async show(owner: SessionId, app: string): Promise<void> {
    const { target } = this.find(owner, app)
    if (!target.driver.canShow) throw new AppError('unsupported', `${target.name} cannot be brought forward.`)
    await target.driver.show(target.handle)
  }

  /**
   * Gives the target back to the background, where that is a separate step.
   * @param owner - the session the target belongs to.
   * @param app - the name the model knows the target by.
   */
  async hide(owner: SessionId, app: string): Promise<void> {
    const { target } = this.find(owner, app)
    if (target.driver.hide === undefined) throw new AppError('unsupported', `${target.name} cannot be sent back.`)
    await target.driver.hide(target.handle)
  }

  /**
   * Forwards an input device event from the panel; without a name it goes to the first target.
   * @param owner - the session the target belongs to.
   * @param app - the name of the target; the session's first target when left out.
   * @param event - the pointer, wheel, or key event to forward.
   */
  async input(owner: SessionId, app: string | undefined, event: InputEvent): Promise<void> {
    const { target } = app === undefined ? this.first(owner) : this.find(owner, app)
    try {
      await target.driver.input(target.handle, event)
    } catch (error) {
      throw AppError.from(error, `forward input to ${target.name}`)
    }
  }

  /**
   * What the panel shows for one session.
   * @param owner - the session to report on.
   * @returns its targets, its action log, and what cannot run when something cannot.
   */
  status(owner: SessionId): AppsStatus {
    const session = this.sessions.get(owner)
    const targets: AppsTarget[] = session === undefined ? [] : [...session.targets.values()].map(target => ({
      name: target.name,
      title: target.last.title,
      kind: target.driver.kind,
      width: target.handle.width,
      height: target.handle.height,
      ...(target.handle.pid === undefined ? {} : { pid: target.handle.pid }),
      canShow: target.driver.canShow,
    }))
    const hasApps = this.options.drivers.app !== undefined
    const hasPages = this.options.drivers.page !== undefined
    return {
      targets,
      log: session === undefined ? [] : [...session.log],
      ...(hasApps && hasPages ? {} : { unavailable: hasPages ? APPS_UNAVAILABLE : hasApps ? PAGES_UNAVAILABLE : `${APPS_UNAVAILABLE} ${PAGES_UNAVAILABLE}` }),
    }
  }

  /**
   * Closes every target of the session and, with them, what ran them.
   * @param owner - the session whose targets to close.
   */
  async release(owner: SessionId): Promise<void> {
    const errors = await this.close(owner)
    if (errors.length > 0) throw new AggregateError(errors, `Closing the apps of session ${owner} failed`)
  }

  /** Closes every target of every session, and the page driver with the last page. */
  async dispose(): Promise<void> {
    this.disposed = true
    const closed = await Promise.all([...this.sessions.keys()].map(owner => this.close(owner)))
    const page = this.page
    this.page = undefined
    const errors = closed.flat()
    if (page !== undefined) await page.dispose().then(() => undefined, (error: unknown) => errors.push(error))
    if (errors.length > 0) throw new AggregateError(errors, 'Closing the apps failed')
  }

  private assertLive(): void {
    if (this.disposed) throw new AppError('unavailable', 'The app tools are shut down.')
  }

  /** Closes the session's targets and its desktop; resolves to what failed to close. */
  private async close(owner: SessionId): Promise<unknown[]> {
    const session = this.sessions.get(owner)
    if (session === undefined) return []
    return this.locked(session, async () => {
      const closing = [...session.targets.values()].map(target => this.exclusive(target, () => target.driver.stop(target.handle)))
      const stopped = await Promise.allSettled(closing)
      session.targets.clear()
      const app = session.app
      session.app = undefined
      const errors: unknown[] = []
      for (const result of stopped) {
        if (result.status === 'rejected') errors.push(result.reason)
      }
      if (app !== undefined) await app.dispose().then(() => undefined, (error: unknown) => errors.push(error))
      this.sessions.delete(owner)
      return errors
    })
  }

  private session(owner: SessionId): Session {
    let session = this.sessions.get(owner)
    if (session === undefined) {
      session = { app: undefined, targets: new Map(), log: [], queue: Promise.resolve() }
      this.sessions.set(owner, session)
    }
    return session
  }

  private find(owner: SessionId, app: string): { session: Session; name: string; target: Target } {
    const session = this.session(owner)
    const name = session.targets.has(app) ? app : [...session.targets.keys()].find(key => key.toLowerCase() === app.toLowerCase())
    const target = name === undefined ? undefined : session.targets.get(name)
    if (name === undefined || target === undefined) {
      const running = [...session.targets.keys()].map(key => JSON.stringify(key)).join(', ')
      throw new AppError('unknown-app', running.length === 0
        ? 'No app is running in this session. Start one with app_start.'
        : `There is no app named ${JSON.stringify(app)} here. Running: ${running}.`)
    }
    return { session, name, target }
  }

  private first(owner: SessionId): { target: Target } {
    const target = this.sessions.get(owner)?.targets.values().next().value
    if (target === undefined) throw new AppError('unknown-app', 'No app is running in this session.')
    return { target }
  }

  /** The session's own driver for programs; the one shared driver for pages, created by the first call. */
  private async driver(session: Session, kind: TargetKind): Promise<Driver> {
    const create = this.options.drivers[kind]
    if (create === undefined) throw new AppError('unavailable', kind === 'app' ? APPS_UNAVAILABLE : PAGES_UNAVAILABLE)
    const existing = kind === 'page' ? this.page : session.app
    if (existing !== undefined) return existing
    const driver = kind === 'page'
      ? await (this.pageStarting ??= create().finally(() => {
        this.pageStarting = undefined
      }))
      : await create()
    if (kind === 'page') this.page = driver
    else session.app = driver
    return driver
  }

  /** Chains onto a session's operations, so starts and stops keep their order. */
  private locked<T>(session: Session, run: () => Promise<T>): Promise<T> {
    const next = session.queue.then(run, run)
    session.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Chains onto a target's operations, so nothing the model or the panel asks for interleaves. */
  private exclusive<T>(target: Target, run: () => Promise<T>): Promise<T> {
    const next = target.queue.then(run, run)
    target.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Runs one operation on a target, alone, and logs how it ended. */
  private attempt(
    owner: SessionId,
    name: string,
    target: Target,
    action: Action,
    run: () => Promise<{ observation: Observation; action: string }>,
  ): Promise<Observation> {
    return this.exclusive(target, async () => {
      try {
        const { observation, action: done } = await run()
        this.record(owner, name, done, false)
        return observation
      } catch (error) {
        this.record(owner, name, action, true)
        if (error instanceof StaleError) throw error
        const { verb, noun } = WORDS[action]
        if (await this.gone(target)) {
          this.sessions.get(owner)?.targets.delete(name)
          throw new AppError('gone', `The app ${JSON.stringify(name)} closed, so the ${noun} did not happen.`)
        }
        throw AppError.from(error, `${verb} ${name}`)
      }
    })
  }

  /** True when nothing is left to observe. */
  private async gone(target: Target): Promise<boolean> {
    try {
      return !(await target.driver.alive(target.handle))
    } catch {
      return false
    }
  }

  private numbered(target: Target, index: number): Element {
    const element = target.last.elements[index - 1]
    if (element === undefined) {
      throw new AppError('range', `There is no element [${index}] in what you last saw, which has ${target.last.elements.length}. Call app_look for the current list.`)
    }
    return element
  }

  /**
   * The element the model means by `index`, checked against the app as it is
   * now: refused when that number no longer names the same element.
   */
  private async resolve(target: Target, index: number): Promise<Element> {
    const seen = this.numbered(target, index)
    const fresh = await this.observe(target, {})
    const now = fresh.elements[index - 1]
    if (now === undefined || !sameElement(seen, now)) throw new StaleError(fresh)
    return seen
  }

  private async observe(target: Target, options: { screenshot?: boolean }): Promise<Observation> {
    const maxElements = Math.max(1, Math.floor(this.options.maxElements()))
    const snapshot = await target.driver.observe(target.handle, {
      maxElements,
      ...(options.screenshot === true ? { screenshot: true } : {}),
      ...(target.scope === undefined ? {} : { within: target.scope.ref }),
    })
    return this.commit(target, snapshot, maxElements)
  }

  /** Numbers a snapshot, applies the element limit, and makes it what the model saw last. */
  private commit(target: Target, snapshot: Snapshot, maxElements: number): Observation {
    const base = target.scope === undefined ? 0 : (snapshot.elements[0]?.depth ?? 0)
    const elements = snapshot.elements.slice(0, maxElements).map(element => ({ ...element, depth: element.depth - base }))
    const observation: Observation = {
      seq: target.last.seq + 1,
      app: target.name,
      kind: target.driver.kind,
      title: snapshot.title,
      elements,
      truncated: snapshot.elements.length > elements.length || snapshot.truncated === true,
      ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
      ...(snapshot.image === undefined ? {} : { image: snapshot.image }),
      ...(target.scope === undefined ? {} : { scope: target.scope.label }),
    }
    target.last = observation
    return observation
  }

  private record(owner: SessionId, app: string, action: string, failed: boolean): void {
    const session = this.session(owner)
    session.log.push({ at: this.now(), app, action, failed })
    if (session.log.length > LOG_LIMIT) session.log.splice(0, session.log.length - LOG_LIMIT)
    this.options.changed?.(owner)
  }
}
