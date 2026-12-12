/** fork(apps): a scriptable driver for the runner, tool, and plugin tests. */
import type { Driver, DriverTarget } from '../src/driver.ts'
import type { ClickAt, Element, Image, InputEvent, ObserveOptions, Snapshot } from '../src/types.ts'

/** One element as a program reports it; its reference is its name, or its role when it has none. */
export function el(role: string, name = '', extra: Partial<Element> = {}): Element {
  return { ref: name || role, role, name, states: [], depth: 0, clickable: true, editable: false, ...extra }
}

/** A tiny image, standing in for a screenshot. */
export function image(): Image {
  return { width: 320, height: 200, data: new Uint8Array([137, 80, 78, 71]) }
}

/** One program of the fake driver: what it shows, and how it fails. */
export interface FakeWindow {
  readonly target: DriverTarget
  title: string
  elements: Element[]
  location?: string
  /** Given when an observation asks for an image. */
  image?: Image
  /** Observations fail with this, as a broken program would. */
  broken?: Error
  /** Actions on this target fail with this; a string is thrown as it is. */
  fails?: Error | string
  /** `alive` fails with this. */
  aliveFails?: Error
  /** Reports that elements were left out. */
  truncated?: boolean
  /** Makes `alive` answer false. */
  dead?: boolean
}

export interface FakeDriverOptions {
  readonly kind?: 'app' | 'page'
  readonly canShow?: boolean
  /** Process id reported for every target. */
  readonly pid?: number
  /** Leaves `hide` out, as a driver without a separate hide step has it. */
  readonly noHide?: boolean
  /** Leaves `go` out, as an app driver has it. */
  readonly noGo?: boolean
  /** `start`, `click`, and `stop` wait for these before they run. */
  readonly gates?: Partial<Record<'start' | 'click' | 'stop', Promise<void>>>
  /** Lists every element whatever the limit asked for, as a driver with no limit of its own would. */
  readonly reportAll?: boolean
  /** Every target started is broken from the first look on. */
  readonly brokenAtStart?: boolean
  /** Thrown by that step of the driver; a string is thrown as it is. */
  readonly errors?: Partial<Record<'start' | 'frame' | 'input' | 'stop' | 'dispose', Error | string>>
}

export interface FakeDriver extends Driver {
  /** The targets this driver started, by target id. */
  readonly windows: Map<string, FakeWindow>
  /** Every call, in order. */
  readonly calls: string[]
  /** What the last observation was asked for. */
  asked: ObserveOptions | undefined
  /** How often `dispose` ran. */
  disposed: number
}

export function fakeDriver(options: FakeDriverOptions = {}): FakeDriver {
  const windows = new Map<string, FakeWindow>()
  const calls: string[] = []
  const step = (name: 'start' | 'click' | 'stop'): Promise<void> => options.gates?.[name] ?? Promise.resolve()
  const fails = (name: 'start' | 'frame' | 'input' | 'stop' | 'dispose'): void => {
    if (options.errors?.[name] !== undefined) throw options.errors[name]
  }
  /** How the program behind a target refuses an action; undefined when it does not. */
  const refusal = (target: DriverTarget): Error | string | undefined => windows.get(target.id)?.fails
  /** Acts on a target, which the program may refuse. */
  const act = (target: DriverTarget, call: string): void => {
    calls.push(call)
    const failure = refusal(target)
    if (failure !== undefined) throw failure
  }
  let count = 0
  return {
    kind: options.kind ?? 'app',
    canShow: options.canShow ?? false,
    windows,
    calls,
    asked: undefined,
    disposed: 0,
    async start(spec) {
      calls.push(`start ${[spec.command ?? spec.url ?? '', ...(spec.args ?? [])].join(' ')}${spec.cwd === undefined ? '' : ` cwd=${spec.cwd}`}`)
      await step('start')
      fails('start')
      const target: DriverTarget = { id: `t${++count}`, width: 800, height: 600, ...(options.pid === undefined ? {} : { pid: options.pid }) }
      windows.set(target.id, {
        target,
        title: spec.url === undefined ? spec.command ?? '' : 'A page',
        elements: [el('button', 'OK'), el('text')],
        ...(spec.url === undefined ? {} : { location: spec.url }),
        ...(options.brokenAtStart ? { broken: new Error('no tree') } : {}),
      })
      return target
    },
    async observe(target, observe) {
      calls.push(`observe ${target.id}${observe.screenshot === true ? ' screenshot' : ''}`)
      const view = windows.get(target.id)
      if (view === undefined) throw new Error(`no such window: ${target.id}`)
      if (view.broken !== undefined) throw view.broken
      this.asked = observe
      const inside = observe.within === undefined ? -1 : view.elements.findIndex(element => element.ref === observe.within)
      const within = inside < 0 ? 0 : inside
      const base = view.elements[within]?.depth ?? 0
      let listed = view.elements.slice(within).filter((element, index) => inside < 0 || index === 0 || element.depth > base)
      let truncated = view.truncated === true
      if (!options.reportAll && listed.length > observe.maxElements) {
        listed = listed.slice(0, observe.maxElements)
        truncated = true
      }
      return {
        title: view.title,
        ...(view.location === undefined ? {} : { location: view.location }),
        elements: listed.map(element => ({ ...element })),
        ...(truncated ? { truncated: true } : {}),
        ...(observe.screenshot === true && view.image !== undefined ? { image: view.image } : {}),
      } satisfies Snapshot
    },
    async click(target, at: ClickAt) {
      await step('click')
      act(target, `click ${target.id} ${JSON.stringify(at)}`)
    },
    async type(target, text, ref) {
      act(target, ['type', target.id, JSON.stringify(text), ref ?? ''].filter(part => part !== '').join(' '))
    },
    async key(target, key) {
      act(target, `key ${target.id} ${key}`)
    },
    ...(options.noGo ? {} : {
      async go(target, url) {
        act(target, `go ${target.id} ${url}`)
      },
    }),
    async frame(target) {
      calls.push(`frame ${target.id}`)
      fails('frame')
      return image()
    },
    async input(target, event: InputEvent) {
      calls.push(`input ${target?.id ?? ''} ${event.type}`)
      fails('input')
    },
    async show(target) {
      calls.push(`show ${target.id}`)
    },
    ...(options.noHide ? {} : {
      async hide(target) {
        calls.push(`hide ${target.id}`)
      },
    }),
    async alive(target) {
      const view = windows.get(target.id)
      if (view?.aliveFails !== undefined) throw view.aliveFails
      return view !== undefined && view.dead !== true
    },
    async stop(target) {
      calls.push(`stop ${target.id}`)
      await step('stop')
      const failure = refusal(target)
      if (failure !== undefined) throw failure
      fails('stop')
      windows.delete(target.id)
    },
    async dispose() {
      this.disposed += 1
      fails('dispose')
      windows.clear()
    },
  }
}
