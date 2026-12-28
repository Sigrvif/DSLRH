/** fork(apps): the runner against a scriptable driver — start, look, act,
 * the stale check, names, order, the log, limits, and shutdown. */
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import type { Driver, DriverTable } from '../src/driver.ts'
import { LOG_LIMIT } from '../src/runner.ts'
import { AppRunner } from '../src/runner.ts'
import type { InputEvent, StartSpec } from '../src/types.ts'
import { el, fakeDriver, image, type FakeDriver, type FakeDriverOptions, type FakeWindow } from './fake-driver.ts'

const OWNER = SessionId('owner')
const OTHER = SessionId('other')
const NOTEPAD = { command: '/usr/bin/notepad' }
const STARTED = 'start "/usr/bin/notepad"'
const APPS_OFF = 'Running programs is not available on this system.'
const PAGES_OFF = 'Opening web pages is not available: the browser cannot be driven.'

interface Rig {
  readonly runner: AppRunner
  /** The app drivers created, one per session, in order. */
  readonly apps: FakeDriver[]
  /** The page drivers created; one serves every session. */
  readonly pages: FakeDriver[]
  /** How often a driver was created so far. */
  readonly creations: () => number
  /** The sessions reported as changed, in order. */
  readonly changed: string[]
}

/** `undefined` leaves that kind of target without a driver; `'fails'` fails creating it. */
type Drivers = Partial<Record<'app' | 'page', 'fails' | FakeDriverOptions>>

interface Settings {
  maxElements?: () => number
  now?: () => number
}

function rig(drivers: Drivers = {}, settings: Settings = {}): Rig {
  const apps: FakeDriver[] = []
  const pages: FakeDriver[] = []
  const changed: string[] = []
  let created = 0
  const make = (kind: 'app' | 'page'): (() => Promise<Driver>) | undefined => {
    const options = drivers[kind]
    if (options === undefined) return undefined
    return async () => {
      created += 1
      if (options === 'fails') throw new Error(kind === 'app' ? 'no compositor' : 'no browser')
      const driver = fakeDriver({ ...options, kind })
      const list = kind === 'app' ? apps : pages
      list.push(driver)
      return driver
    }
  }
  const app = make('app')
  const page = make('page')
  const table: DriverTable = {
    ...(app === undefined ? {} : { app }),
    ...(page === undefined ? {} : { page }),
  }
  const runner = new AppRunner({
    drivers: table,
    maxElements: settings.maxElements ?? (() => 400),
    now: settings.now ?? (() => 0),
    changed: (owner) => { changed.push(owner) },
  })
  return { runner, apps, pages, changed, creations: () => created }
}

/** A latch a fake driver step waits on. */
function latch(): { opened: Promise<void>; open: () => void } {
  let open!: () => void
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open }
}

/** The rig with one program, `notepad`, already started. */
async function opened(options: FakeDriverOptions = {}, settings?: Settings): Promise<Rig & { view: FakeWindow }> {
  const r = rig({ app: options }, settings)
  await r.runner.start(OWNER, NOTEPAD)
  const view = r.apps[0]?.windows.get('t1')
  if (view === undefined) throw new Error('the fake driver started no window')
  return { ...r, view }
}

const callsStarting = (driver: FakeDriver | undefined, prefix: string): string[] =>
  (driver?.calls ?? []).filter(call => call.startsWith(prefix))
const actions = (r: Rig, owner = OWNER): string[] => r.runner.status(owner).log.map(entry => entry.action)

describe('starting', () => {
  it('starts a program on the session\'s own driver and returns how it looks', async () => {
    const { runner, apps, pages, changed } = rig({ app: { pid: 4242 }, page: {} })
    const { name, observation } = await runner.start(OWNER, { command: '/usr/bin/notepad', args: ['notes.txt'] })
    expect(name).toBe('notepad')
    expect(observation).toMatchObject({ seq: 1, app: 'notepad', kind: 'app', title: '/usr/bin/notepad', truncated: false })
    expect(observation.elements.map(element => element.role)).toEqual(['button', 'text'])
    expect(apps[0]?.calls).toEqual(['start /usr/bin/notepad notes.txt', 'observe t1'])
    expect(apps[0]?.asked).toEqual({ maxElements: 400 })
    expect(pages).toHaveLength(0)
    expect(changed).toEqual([OWNER])
    expect(runner.status(OWNER).targets).toEqual([
      { name: 'notepad', title: '/usr/bin/notepad', kind: 'app', width: 800, height: 600, pid: 4242, canShow: false },
    ])
  })

  it('names a target after the program, the address, or the name it was given', async () => {
    const { runner } = rig({ app: {}, page: {} })
    const cases: [StartSpec, string][] = [
      [{ command: 'C:\\Tools\\Notes.exe' }, 'Notes'],
      [{ command: '/usr/bin/' }, 'app'],
      [{ command: '.exe' }, 'app'],
      [{ url: 'https://example.com/a?b=1' }, 'example.com'],
      [{ url: 'not a url' }, 'page'],
      [{ url: 'mailto:someone@example.com' }, 'page'],
      [{ command: 'x', name: '   ' }, 'app'],
      [{ command: 'x', name: '  My   App  ' }, 'My App'],
      [{ command: 'x', name: `a${'b'.repeat(60)}` }, `a${'b'.repeat(38)}…`],
    ]
    for (const [index, [spec, expected]] of cases.entries()) {
      expect((await runner.start(SessionId(`name-${index}`), spec)).name, JSON.stringify(spec)).toBe(expected)
    }
  })

  it('keeps names apart, with no regard to case', async () => {
    const { runner } = rig({ app: {} })
    await runner.start(OWNER, { command: 'notes' })
    expect((await runner.start(OWNER, { command: 'notes' })).name).toBe('notes 2')
    expect((await runner.start(OWNER, { command: 'x', name: 'NOTES' })).name).toBe('NOTES 3')
    expect((await runner.look(OWNER, 'Notes 2')).app).toBe('notes 2')
  })

  it('refuses the hundredth target of one name', async () => {
    const { runner } = rig({ app: {} })
    for (let count = 0; count < 99; count++) await runner.start(OWNER, { command: 'x', name: 'app' })
    await expect(runner.start(OWNER, { command: 'x', name: 'app' })).rejects.toMatchObject({
      code: 'failed', message: 'Too many apps are already named "app".',
    })
  })

  it('needs a program or an address', async () => {
    const { runner } = rig({ app: {} })
    for (const spec of [{ name: 'nothing' }, { command: '' }]) {
      await expect(runner.start(OWNER, spec)).rejects.toMatchObject({ code: 'unsupported', message: 'app_start needs command or url.' })
    }
  })

  it('reports a program that does not start, and leaves nothing behind', async () => {
    const { runner, apps } = rig({ app: { errors: { start: new Error('No such file or directory') } }, page: {} })
    await expect(runner.start(OWNER, { command: 'nope' })).rejects.toMatchObject({
      code: 'failed', message: 'Could not start "nope": No such file or directory',
    })
    expect(runner.status(OWNER)).toEqual({ targets: [], log: [{ at: 0, app: 'nope', action: 'start "nope"', failed: true }] })
    expect(apps[0]?.calls).toEqual(['start nope'])
  })

  it('closes a program again when its first look fails', async () => {
    const { runner, apps } = rig({ app: { brokenAtStart: true, errors: { stop: 'still running' } } })
    await expect(runner.start(OWNER, { command: 'nope' })).rejects.toMatchObject({ code: 'failed', message: 'Could not read nope after starting it: no tree' })
    expect(runner.status(OWNER)).toEqual({
      targets: [], log: [{ at: 0, app: 'nope', action: 'start "nope"', failed: true }], unavailable: PAGES_OFF,
    })
    expect(apps[0]?.calls).toEqual(['start nope', 'observe t1', 'stop t1'])
  })

  it('says when nothing can run programs, or open pages', async () => {
    const none = rig()
    await expect(none.runner.start(OWNER, { command: 'x' })).rejects.toMatchObject({ code: 'unavailable', message: APPS_OFF })
    await expect(none.runner.start(OWNER, { url: 'https://example.com' })).rejects.toMatchObject({ code: 'unavailable', message: PAGES_OFF })
    expect(none.runner.status(OWNER)).toEqual({ targets: [], log: [], unavailable: `${APPS_OFF} ${PAGES_OFF}` })
    expect(none.creations()).toBe(0)
    expect(rig({ app: {} }).runner.status(OWNER).unavailable).toBe(PAGES_OFF)
    expect(rig({ page: {} }).runner.status(OWNER).unavailable).toBe(APPS_OFF)
    expect(rig({ app: {}, page: {} }).runner.status(OWNER)).not.toHaveProperty('unavailable')
  })

  it('says when the desktop, or the browser, cannot start, and tries again next time', async () => {
    const { runner, creations } = rig({ app: 'fails', page: 'fails' })
    await expect(runner.start(OWNER, { command: 'x' })).rejects.toMatchObject({ code: 'failed', message: 'Could not start the desktop: no compositor' })
    await expect(runner.start(OWNER, { url: 'https://a.dev' })).rejects.toMatchObject({ code: 'failed', message: 'Could not start the browser: no browser' })
    await expect(runner.start(OWNER, { url: 'https://a.dev' })).rejects.toMatchObject({ code: 'failed' })
    expect(creations()).toBe(3)
  })

  it('runs the pages of every session on one driver, and the programs of each session on their own', async () => {
    const { runner, apps, pages } = rig({ app: {}, page: {} })
    const page = (await runner.start(OWNER, { url: 'https://example.com' })).observation
    expect(page).toMatchObject({ kind: 'page', app: 'example.com', title: 'A page', location: 'https://example.com' })
    await runner.start(OTHER, { url: 'https://example.org' })
    expect(pages.map(driver => callsStarting(driver, 'start'))).toEqual([['start https://example.com', 'start https://example.org']])
    // Two sessions starting a page at once still get the one driver.
    await Promise.all([runner.start(SessionId('a'), { url: 'https://a.dev' }), runner.start(SessionId('b'), { url: 'https://b.dev' })])
    expect(pages).toHaveLength(1)
    await runner.start(OWNER, { command: 'x' })
    await runner.start(OTHER, { command: 'y' })
    expect(apps.map(driver => callsStarting(driver, 'start'))).toEqual([['start x'], ['start y']])
  })
})

describe('looking and acting', () => {
  it('looks again, inside one element, and with an image', async () => {
    const r = await opened()
    const { runner, apps, view } = r
    view.image = image()
    view.elements = [el('dialog'), el('button', 'OK', { depth: 1 })]
    expect((await runner.look(OWNER, 'notepad')).seq).toBe(2)
    const inside = await runner.look(OWNER, 'notepad', { element: 1, screenshot: true })
    expect(inside).toMatchObject({ seq: 3, scope: '[1] dialog', image: { width: 320, height: 200 } })
    expect(inside.elements.map(element => [element.role, element.depth])).toEqual([['dialog', 0], ['button', 1]])
    expect(apps[0]?.asked).toEqual({ maxElements: 400, screenshot: true, within: 'dialog' })
    // The narrowing lasts until the next look without an element.
    const all = await runner.look(OWNER, 'notepad')
    expect(all).not.toHaveProperty('scope')
    expect(all).not.toHaveProperty('image')
    expect(actions(r)).toEqual([STARTED, 'look', 'look inside [1] with screenshot', 'look'])
  })

  it('refuses an element number outside what was last seen', async () => {
    const { runner } = await opened()
    await expect(runner.look(OWNER, 'notepad', { element: 9 })).rejects.toMatchObject({
      code: 'range', message: 'There is no element [9] in what you last saw, which has 2. Call app_look for the current list.',
    })
    await expect(runner.click(OWNER, 'notepad', { element: 0 })).rejects.toMatchObject({ code: 'range' })
    await expect(runner.type(OWNER, 'notepad', 'x', -1)).rejects.toMatchObject({ code: 'range' })
    expect(runner.status(OWNER).log.map(entry => [entry.action, entry.failed])).toEqual([
      [STARTED, false], ['look', true], ['click', true], ['type', true],
    ])
  })

  it('clicks an element by its number, a position, or scrolls', async () => {
    const { runner, apps } = await opened()
    await runner.look(OWNER, 'notepad')
    expect((await runner.click(OWNER, 'notepad', { element: 2 })).seq).toBe(4)
    await runner.click(OWNER, 'notepad', { x: 12, y: 34 })
    await runner.click(OWNER, 'notepad', { scroll: 'down' })
    expect(callsStarting(apps[0], 'click')).toEqual(['click t1 {"ref":"text"}', 'click t1 {"x":12,"y":34}', 'click t1 {"scroll":"down"}'])
    expect(runner.status(OWNER).log.map(entry => entry.action)).toEqual([STARTED, 'look', 'click [2]', 'click 12,34', 'scroll down'])
  })

  it('needs an element, a position, or a direction', async () => {
    const { runner, apps } = await opened()
    await expect(runner.click(OWNER, 'notepad', {})).rejects.toMatchObject({ code: 'unsupported', message: 'app_click needs element, or x and y, or scroll.' })
    await expect(runner.click(OWNER, 'notepad', { x: 1 })).rejects.toMatchObject({ code: 'unsupported' })
    expect(callsStarting(apps[0], 'click')).toEqual([])
  })

  it('refuses a number whose element changed, and shows what is there now instead', async () => {
    const { runner, apps, view } = await opened()
    await runner.look(OWNER, 'notepad')
    view.elements = [el('button', 'Cancel'), el('text', 'edited')]
    await expect(runner.click(OWNER, 'notepad', { element: 1 })).rejects.toMatchObject({
      code: 'stale',
      observation: { seq: 3, elements: [expect.objectContaining({ name: 'Cancel' }), expect.objectContaining({ name: 'edited' })] },
    })
    expect(callsStarting(apps[0], 'click')).toEqual([])
    expect(runner.status(OWNER).log.at(-1)).toMatchObject({ app: 'notepad', action: 'click', failed: true })
    // A shorter list makes the number stale too.
    view.elements = [el('button', 'Cancel')]
    await expect(runner.click(OWNER, 'notepad', { element: 2 })).rejects.toMatchObject({ code: 'stale' })
    expect((await runner.look(OWNER, 'notepad')).elements).toHaveLength(1)
  })

  it('types, presses keys, and loads pages', async () => {
    const { runner, apps } = await opened()
    await runner.look(OWNER, 'notepad')
    await runner.type(OWNER, 'notepad', 'hello world')
    await runner.type(OWNER, 'notepad', 'bye', 2)
    await runner.type(OWNER, 'notepad', `${'a'.repeat(61)} b`)
    await runner.key(OWNER, 'notepad', 'ctrl+s')
    await runner.go(OWNER, 'notepad', `https://example.com/${'p'.repeat(80)}`)
    expect(apps[0]?.calls.slice(3)).toEqual([
      'type t1 "hello world"', 'observe t1',
      'observe t1', 'type t1 "bye" text', 'observe t1',
      `type t1 ${JSON.stringify(`${'a'.repeat(61)} b`)}`, 'observe t1',
      'key t1 ctrl+s', 'observe t1',
      `go t1 https://example.com/${'p'.repeat(80)}`, 'observe t1',
    ])
    expect(runner.status(OWNER).log.map(entry => entry.action)).toEqual([
      STARTED, 'look', 'type "hello world"', 'type "bye" into [2]', `type "${'a'.repeat(59)}…"`, 'key ctrl+s',
      `go "https://example.com/${'p'.repeat(59)}…"`,
    ])
  })

  it('loads pages in pages only', async () => {
    const { runner, apps } = await opened({ noGo: true })
    await expect(runner.go(OWNER, 'notepad', 'https://example.com')).rejects.toMatchObject({
      code: 'unsupported',
      message: 'app_go needs a web page. Start a web page with app_start { url }; a browser launched as a program is not a page target.',
    })
    expect(callsStarting(apps[0], 'go')).toEqual([])
    expect(runner.status(OWNER).log.at(-1)).toMatchObject({ action: 'go', failed: true })
  })

  it('reports an action that failed while the app is still there', async () => {
    const { runner, view } = await opened()
    view.fails = new Error('no such element')
    await expect(runner.click(OWNER, 'notepad', { element: 1 })).rejects.toMatchObject({ code: 'failed', message: 'Could not click in notepad: no such element' })
    expect(runner.status(OWNER).targets).toHaveLength(1)
    expect(runner.status(OWNER).log.at(-1)).toMatchObject({ action: 'click', failed: true })
  })

  it('names the action that failed', async () => {
    const { runner, view } = await opened()
    view.fails = new Error('refused')
    await expect(runner.click(OWNER, 'notepad', { x: 1, y: 2 })).rejects.toMatchObject({ code: 'failed', message: 'Could not click in notepad: refused' })
    await expect(runner.type(OWNER, 'notepad', 'x')).rejects.toMatchObject({ message: 'Could not type into notepad: refused' })
    await expect(runner.key(OWNER, 'notepad', 'a')).rejects.toMatchObject({ message: 'Could not send a key to notepad: refused' })
    await expect(runner.go(OWNER, 'notepad', 'https://a.dev')).rejects.toMatchObject({ message: 'Could not load a page in notepad: refused' })
    expect(runner.status(OWNER).log.map(entry => [entry.action, entry.failed])).toEqual([
      [STARTED, false], ['click', true], ['type', true], ['key', true], ['go', true],
    ])
  })

  it('names the look that failed inside another action', async () => {
    const { runner, view } = await opened()
    view.broken = new Error('no tree')
    await expect(runner.look(OWNER, 'notepad')).rejects.toMatchObject({ code: 'failed', message: 'Could not look at notepad: no tree' })
    await expect(runner.type(OWNER, 'notepad', 'x', 1)).rejects.toMatchObject({ code: 'failed', message: 'Could not type into notepad: no tree' })
    expect(runner.status(OWNER).log.map(entry => [entry.action, entry.failed])).toEqual([[STARTED, false], ['look', true], ['type', true]])
  })

  it('names a failure that is not an error', async () => {
    const { runner, view } = await opened()
    view.fails = 'refused by the program'
    await expect(runner.click(OWNER, 'notepad', { x: 1, y: 2 })).rejects.toMatchObject({ code: 'failed', message: 'Could not click in notepad: refused by the program' })
  })

  it('still reports a failure when it cannot tell whether the app is there', async () => {
    const { runner, view } = await opened()
    view.fails = new Error('no such element')
    view.aliveFails = new Error('no seat')
    await expect(runner.click(OWNER, 'notepad', { element: 1 })).rejects.toMatchObject({ code: 'failed', message: 'Could not click in notepad: no such element' })
    expect(runner.status(OWNER).targets).toHaveLength(1)
  })

  it('reports an app that closed while it was driven', async () => {
    const { runner, view } = await opened()
    view.fails = new Error('window is gone')
    view.dead = true
    await expect(runner.click(OWNER, 'notepad', { element: 1 })).rejects.toMatchObject({ code: 'gone', message: 'The app "notepad" closed, so the click did not happen.' })
    expect(runner.status(OWNER).targets).toEqual([])
    await expect(runner.look(OWNER, 'notepad')).rejects.toMatchObject({ code: 'unknown-app', message: 'No app is running in this session. Start one with app_start.' })
    await expect(runner.frame(OWNER)).rejects.toMatchObject({ code: 'unknown-app', message: 'No app is running in this session.' })
  })

  it('finds an app by name with no regard to case, and names the running ones when the name is unknown', async () => {
    const { runner } = await opened()
    await runner.start(OWNER, { command: 'calc' })
    expect((await runner.look(OWNER, 'NOTEPAD')).app).toBe('notepad')
    await expect(runner.look(OWNER, 'paint')).rejects.toMatchObject({
      code: 'unknown-app', message: 'There is no app named "paint" here. Running: "notepad", "calc".',
    })
  })
})

describe('what the panel asks for', () => {
  it('closes a target, and reports one that does not close', async () => {
    const { runner, apps, view } = await opened()
    await runner.start(OWNER, { command: 'calc' })
    await runner.stop(OWNER, 'calc')
    expect(runner.status(OWNER).targets.map(target => target.name)).toEqual(['notepad'])
    expect(runner.status(OWNER).log.at(-1)).toMatchObject({ app: 'calc', action: 'stop', failed: false })
    view.fails = new Error('still busy')
    await expect(runner.stop(OWNER, 'notepad')).rejects.toMatchObject({ code: 'failed', message: 'Could not close notepad: still busy' })
    expect(runner.status(OWNER).targets).toEqual([])
    expect(runner.status(OWNER).log.at(-1)).toMatchObject({ app: 'notepad', action: 'stop', failed: true })
    expect(callsStarting(apps[0], 'stop')).toEqual(['stop t2', 'stop t1'])
  })

  it('captures a target by name, or the first one', async () => {
    const { runner, apps } = await opened()
    await runner.start(OWNER, { command: 'calc' })
    const captured: unknown = await runner.frame(OWNER, 'calc')
    expect(captured).toEqual(image())
    expect(await runner.frame(OWNER)).toEqual(image())
    expect(callsStarting(apps[0], 'frame')).toEqual(['frame t2', 'frame t1'])
  })

  it('reports a capture that fails', async () => {
    const { runner } = rig({ app: { errors: { frame: new Error('no pixels') } } })
    await runner.start(OWNER, NOTEPAD)
    await expect(runner.frame(OWNER)).rejects.toMatchObject({ code: 'failed', message: 'Could not capture notepad: no pixels' })
  })

  it('brings a target to the user, or back, when its driver can', async () => {
    const { runner, apps } = await opened({ canShow: true })
    await runner.show(OWNER, 'notepad')
    await runner.hide(OWNER, 'notepad')
    expect(apps[0]?.calls.slice(2)).toEqual(['show t1', 'hide t1'])
    expect(runner.status(OWNER).targets[0]?.canShow).toBe(true)
  })

  it('refuses to show or hide what the driver cannot', async () => {
    const { runner, apps } = await opened({ noHide: true })
    await expect(runner.show(OWNER, 'notepad')).rejects.toMatchObject({ code: 'unsupported', message: 'notepad cannot be brought forward.' })
    await expect(runner.hide(OWNER, 'notepad')).rejects.toMatchObject({ code: 'unsupported', message: 'notepad cannot be sent back.' })
    expect(apps[0]?.calls).toHaveLength(2)
  })

  it('forwards the user\'s input, by name or to the first target', async () => {
    const { runner, apps } = await opened()
    await runner.start(OWNER, { command: 'calc' })
    const event: InputEvent = { type: 'keyDown', key: 'a' }
    await runner.input(OWNER, 'calc', event)
    await runner.input(OWNER, undefined, event)
    expect(callsStarting(apps[0], 'input')).toEqual(['input t2 keyDown', 'input t1 keyDown'])
  })

  it('reports input that cannot be forwarded', async () => {
    const { runner } = rig({ app: { errors: { input: new Error('seat busy') } } })
    await runner.start(OWNER, NOTEPAD)
    await expect(runner.input(OWNER, 'notepad', { type: 'pointerMove', x: 1, y: 2 })).rejects.toMatchObject({
      code: 'failed', message: 'Could not forward input to notepad: seat busy',
    })
  })
})

describe('limits and log', () => {
  it('cuts the list at the element limit, as read for each look', async () => {
    let limit = 3
    const { runner, apps, view } = await opened({ reportAll: true }, { maxElements: () => limit })
    view.elements = Array.from({ length: 10 }, (_, index) => el('item', `item ${index}`))
    expect(await runner.look(OWNER, 'notepad')).toMatchObject({
      truncated: true,
      elements: [expect.objectContaining({ name: 'item 0' }), expect.objectContaining({ name: 'item 1' }), expect.objectContaining({ name: 'item 2' })],
    })
    limit = 400
    const all = await runner.look(OWNER, 'notepad')
    expect(all.elements).toHaveLength(10)
    expect(all.truncated).toBe(false)
    expect(apps[0]?.asked?.maxElements).toBe(400)
  })

  it('numbers a narrowed look from the top again when its element is gone', async () => {
    const { runner, view } = await opened()
    await runner.look(OWNER, 'notepad', { element: 1 })
    view.elements = []
    expect(await runner.look(OWNER, 'notepad', { element: 1 })).toMatchObject({ scope: '[1] button "OK"', elements: [], truncated: false })
  })

  it('passes on that the driver left elements out', async () => {
    const { runner, view } = await opened()
    view.truncated = true
    expect((await runner.look(OWNER, 'notepad')).truncated).toBe(true)
  })

  it('keeps the last 200 lines of a session\'s log', async () => {
    let clock = 0
    const { runner } = rig({ app: {} }, { now: () => clock++ })
    await runner.start(OWNER, NOTEPAD)
    for (let count = 0; count < LOG_LIMIT + 5; count++) await runner.key(OWNER, 'notepad', `k${count}`)
    const log = runner.status(OWNER).log
    expect(log).toHaveLength(LOG_LIMIT)
    expect(log[0]).toMatchObject({ at: 6, action: 'key k5' })
    expect(log.at(-1)).toMatchObject({ at: 205, action: `key k${LOG_LIMIT + 4}` })
  })
})

describe('order', () => {
  it('runs one target\'s operations one after another', async () => {
    const gate = latch()
    const { runner, apps } = await opened({ gates: { click: gate.opened } })
    const clicking = runner.click(OWNER, 'notepad', { element: 1 })
    const looking = runner.look(OWNER, 'notepad', { screenshot: true })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(callsStarting(apps[0], 'observe')).toEqual(['observe t1', 'observe t1'])
    gate.open()
    await Promise.all([clicking, looking])
    expect(apps[0]?.calls.slice(2)).toEqual(['observe t1', 'click t1 {"ref":"OK"}', 'observe t1', 'observe t1 screenshot'])
  })

  it('keeps starts and stops in order', async () => {
    const { runner } = await opened()
    await runner.start(OWNER, { command: 'calc', name: 'notes' })
    await Promise.all([runner.stop(OWNER, 'notes'), runner.start(OWNER, { command: 'x', name: 'notes' })])
    expect(runner.status(OWNER).targets.map(target => target.name)).toEqual(['notepad', 'notes'])
  })
})

describe('shutdown', () => {
  it('closes a session\'s targets and its desktop, and leaves the pages of other sessions alone', async () => {
    const { runner, apps, pages } = rig({ app: {}, page: {} })
    await runner.start(OWNER, { command: 'x' })
    await runner.start(OWNER, { url: 'https://example.com' })
    await runner.start(OTHER, { url: 'https://example.org' })
    await runner.release(OWNER)
    expect(runner.status(OWNER)).toEqual({ targets: [], log: [] })
    expect(apps[0]?.disposed).toBe(1)
    expect(callsStarting(apps[0], 'stop')).toEqual(['stop t1'])
    expect(callsStarting(pages[0], 'stop')).toEqual(['stop t1'])
    expect(pages[0]?.disposed).toBe(0)
    expect(runner.status(OTHER).targets.map(target => target.name)).toEqual(['example.org'])
    expect(runner.status(OTHER)).not.toHaveProperty('unavailable')
  })

  it('does nothing for a session without apps', async () => {
    const { runner, creations } = rig({ app: {}, page: {} })
    await runner.release(OWNER)
    expect(creations()).toBe(0)
  })

  it('collects what failed to close', async () => {
    const { runner, apps } = rig({ app: { errors: { stop: new Error('busy'), dispose: new Error('no seat left') } } })
    await runner.start(OWNER, { command: 'x' })
    await runner.start(OWNER, { command: 'y' })
    await expect(runner.release(OWNER)).rejects.toMatchObject({
      errors: [{ message: 'busy' }, { message: 'busy' }, { message: 'no seat left' }],
      message: `Closing the apps of session ${OWNER} failed`,
    })
    expect(runner.status(OWNER).targets).toEqual([])
    expect(apps[0]?.disposed).toBe(1)
  })

  it('closes everything on shutdown, and refuses work after it', async () => {
    const { runner, apps, pages } = rig({ app: {}, page: {} })
    await runner.start(OWNER, { command: 'x' })
    await runner.start(OTHER, { url: 'https://example.org' })
    await runner.dispose()
    expect(apps[0]?.disposed).toBe(1)
    expect(pages[0]?.disposed).toBe(1)
    expect(runner.status(OWNER)).toEqual({ targets: [], log: [] })
    const shut = { code: 'unavailable', message: 'The app tools are shut down.' }
    await expect(runner.start(OWNER, { command: 'x' })).rejects.toMatchObject(shut)
    await expect(runner.look(OWNER, 'x')).rejects.toMatchObject(shut)
    await expect(runner.click(OWNER, 'x', { element: 1 })).rejects.toMatchObject(shut)
    await expect(runner.type(OWNER, 'x', 't')).rejects.toMatchObject(shut)
    await expect(runner.key(OWNER, 'x', 'a')).rejects.toMatchObject(shut)
    await expect(runner.go(OWNER, 'x', 'https://a.dev')).rejects.toMatchObject(shut)
    await expect(runner.stop(OWNER, 'x')).rejects.toMatchObject(shut)
  })

  it('collects what failed to close on shutdown', async () => {
    const { runner } = rig({ page: { errors: { stop: new Error('tab stuck'), dispose: new Error('browser stuck') } } })
    await runner.start(OWNER, { url: 'https://example.com' })
    await expect(runner.dispose()).rejects.toMatchObject({
      errors: [{ message: 'tab stuck' }, { message: 'browser stuck' }],
      message: 'Closing the apps failed',
    })
  })

  it('refuses a start that was queued behind its session\'s release', async () => {
    const { runner } = rig({ app: {} })
    await runner.start(OWNER, { command: 'x' })
    const releasing = runner.release(OWNER)
    const starting = runner.start(OWNER, { command: 'y' })
    await releasing
    await expect(starting).rejects.toMatchObject({ code: 'unavailable', message: 'The session that asked for this app is closed.' })
    expect(runner.status(OWNER).targets).toEqual([])
  })

  it('refuses a start that was pending when the runner shut down', async () => {
    const gate = latch()
    const { runner, apps } = rig({ app: { gates: { start: gate.opened } } })
    const first = runner.start(OWNER, { command: 'x' })
    await new Promise<void>(resolve => setImmediate(resolve))
    const refused = expect(runner.start(OWNER, { command: 'y' })).rejects.toMatchObject({ code: 'unavailable', message: 'The app tools are shut down.' })
    const shuttingDown = runner.dispose()
    gate.open()
    await first
    await refused
    await shuttingDown
    expect(callsStarting(apps[0], 'stop')).toEqual(['stop t1'])
  })
})
