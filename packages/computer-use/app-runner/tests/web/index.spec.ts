/**
 * The web driver against a fake browser: the page tools' routes over the
 * BiDi protocol — start as a background tab, look, click by element,
 * position and wheel, type and keys, the panel's input, show, go, stop —
 * and every way the browser can be missing, silent, or refuse.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { encodePng } from '../../src/png.ts'
import type { DriverTarget } from '../../src/driver.ts'
import { readOutline } from '../../src/web/outline.ts'
import { WebPageDriver, bundledBrowserPath, portFromLauncher, requestLauncherPort, webDrivers } from '../../src/web/index.ts'
import { FakeBidi } from './fake-bidi.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-browser.mjs')

const roots: string[] = []
const children: SubprocessHandle[] = []

afterEach(async () => {
  for (const child of children.splice(0)) child.terminate()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})


/** What a reader refuses, as the message. */
function readerSafe(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return 'no refusal'
}

/** The port an endpoint URL names. */
function portOf(url: string): number {
  const found = url.match(/:(\d+)\//)
  if (found === null) throw new Error(`no port in ${url}`)
  return Number(found[1])
}

/** The outline the fake page answers with. */
const OUTLINE = JSON.stringify({
  title: 'Fruit search',
  location: 'file:///fixture/home',
  truncated: false,
  lines: [
    { r: 'd1', role: 'textbox', n: 'search', v: 'apples', s: ['focused'], b: [10, 20, 200, 30], c: true, e: true, d: 1 },
    { r: 'd2', role: 'button', n: 'Go', s: [], b: [220, 20, 60, 30], c: true, e: false, d: 1 },
    { r: 'd3', role: 'heading', n: 'Results', s: [], b: [10, 70, 300, 40], c: false, e: false, d: 0 },
  ],
})

/** A tiny picture, as the browser would return one. */
const PICTURE = encodePng(4, 2, new Uint8Array(4 * 2 * 4).fill(9)).toString('base64')

/** What the fake page answers, wherever the expression's own words decide. */
function fakePage(_method: string, params: Record<string, unknown>): { result: Record<string, unknown> } {
  const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
  // The action scripts come first: they mention the tags too.
  if (expression.includes('[data-dsh="d9"]')) return { result: { type: 'string', value: 'gone' } }
  if (expression.includes('[data-dsh="d3"]') && expression.includes('isContentEditable')) return { result: { type: 'string', value: 'no text' } }
  if (expression.includes("querySelector('[data-dsh=") || expression.includes('elementFromPoint')) return { result: { type: 'string', value: 'ok' } }
  if (expression.includes('scrollWidth')) return { result: { type: 'string', value: JSON.stringify([1200, 800]) } }
  if (expression.includes('data-dsh')) return { result: { type: 'string', value: OUTLINE } }
  return { result: { type: 'string', value: 'ok' } }
}

/** The common answers of a browser with one user tab and the driver's tab. */
function fakeBrowser(): (method: string, params: Record<string, unknown>) => { result: Record<string, unknown> } {
  return (method, params) => {
    if (method === 'session.new') return { result: { sessionId: 's1', capabilities: {} } }
    if (method === 'browsingContext.getTree') return { result: { contexts: [{ context: 'user', url: 'about:blank' }, { context: 'tab-1', url: 'file:///fixture/home' }] } }
    if (method === 'browsingContext.create') return { result: { context: 'tab-1' } }
    if (method === 'browsingContext.navigate') return { result: { url: String(params['url']), navigation: 'n1' } }
    if (method === 'browsingContext.captureScreenshot') return { result: { data: PICTURE } }
    return fakePage(method, params)
  }
}

/** A target, as a start left one. */
function target(): DriverTarget {
  return { id: 'tab-1', width: 1200, height: 800, place: 'tab-1' }
}

/** A home with the port file the launcher would leave beside the fake's endpoint. */
async function homeOf(fake: FakeBidi): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-web-'))
  roots.push(root)
  const home = join(root, 'app-runner')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'browser-port'), String(portOf(fake.url)))
  return home
}

/** The key steps of every `input.performActions` request, in order. */
function keyActions(fake: FakeBidi): { type: string; value: string }[][] {
  return fake.asked.filter(one => one.method === 'input.performActions').map((one) => {
    const sources = one.params['actions'] as { actions: { type: string; value: string }[] }[] | undefined
    return sources?.[0]?.actions ?? []
  })
}

/** What answers the driver's requests in an attached test. */
type PageResult = { result: Record<string, unknown> }
type PageAnswer = (method: string, params: Record<string, unknown>) => PageResult | Promise<PageResult>

/** Runs one test against an attached fake browser. */
async function withPage<T>(
  answer: PageAnswer,
  run: (driver: WebPageDriver, fake: FakeBidi) => Promise<T>,
): Promise<T> {
  const fake = await FakeBidi.start(answer)
  const driver = new WebPageDriver({
    home: await homeOf(fake),
    spawn: () => { throw new Error('no browser should be spawned while a port is left') },
    connectTimeoutMs: 2000,
    opTimeoutMs: 2000,
  })
  try {
    return await run(driver, fake)
  } finally {
    await driver.dispose().catch(() => {})
    await fake.close()
  }
}

/** One spawner over a real Node child, shaped as the subprocess seam takes it. */
function nodeHandle(spec: SubprocessSpawnSpec): SubprocessHandle {
  const child = nodeSpawn(spec.argv[0] ?? '', spec.argv.slice(1), { cwd: spec.cwd, env: { ...process.env, ...(spec.env ?? {}) } })
  let said = ''
  child.stdout?.on('data', (chunk) => { said += String(chunk) })
  child.stderr?.on('data', (chunk) => { said += String(chunk) })
  return {
    pid: child.pid,
    stdin: child.stdin ?? undefined,
    stdout: child.stdout ?? undefined,
    stderr: child.stderr ?? undefined,
    control: undefined,
    collected: {
      stdout: { readFrom: (from: number) => ({ text: said.slice(from), nextOffset: Math.max(from, said.length), lossy: false }) },
      stderr: { readFrom: (from: number) => ({ text: said.slice(from), nextOffset: Math.max(from, said.length), lossy: false }) },
    },
    terminate: () => { child.kill() },
    waitForExit: async () => true,
    done: new Promise((resolve) => {
      child.once('exit', (code, signal) => { resolve({ exitCode: code, signal }) })
    }),
  }
}

/** Runs one test against the driver's own spawned fake browser. */
async function withSpawned<T>(
  run: (driver: WebPageDriver, log: string[]) => Promise<T>,
  fixtureScript: Record<string, unknown> = { fallback: 'page' },
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-webspawn-'))
  roots.push(root)
  const home = join(root, 'app-runner')
  mkdirSync(home, { recursive: true })
  const log: string[] = []
  chmodSync(FIXTURE, 0o755)
  const driver = new WebPageDriver({
    home,
    browserPath: FIXTURE,
    spawn: (spec) => { const handle = nodeHandle(spec); children.push(handle); return handle },
    connectTimeoutMs: 5000,
    opTimeoutMs: 3000,
    log: (line) => { log.push(line) },
  })
  process.env.FAKE_BROWSER_SCRIPT = JSON.stringify(fixtureScript)
  try {
    return await run(driver, log)
  } finally {
    delete process.env.FAKE_BROWSER_SCRIPT
    await driver.dispose().catch(() => {})
  }
}

describe('the start of a page', () => {
  it('opens a background tab beside the user\'s, navigates it, and takes its size from the page', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      const started = await driver.start({ url: 'file:///fixture/home' })
      expect(started).toEqual({ id: 'tab-1', place: 'tab-1', width: 1200, height: 800 })
      const methods = fake.asked.map(one => one.method)
      expect(methods).toContain('session.new')
      expect(methods).toContain('browsingContext.getTree')
      const created = fake.asked.find(one => one.method === 'browsingContext.create')
      expect(created?.params).toEqual({ type: 'tab', background: true, referenceContext: 'user' })
      const navigated = fake.asked.find(one => one.method === 'browsingContext.navigate')
      expect(navigated?.params).toMatchObject({ url: 'file:///fixture/home', wait: 'complete' })
    })
  })

  it('refuses a command, and a start with no address', async () => {
    await withPage(fakeBrowser(), async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('A page is opened by its address')
      await expect(driver.start({})).rejects.toThrow('A page needs a url.')
    })
  })

  it('closes a tab whose first navigation failed, and says so', async () => {
    await withPage((method, params) => {
      if (method === 'browsingContext.navigate') return { error: { code: 'unknown address', message: 'The address is not one the browser understands.' } }
      if (method === 'browsingContext.close') void params
      return fakeBrowser()(method, params)
    }, async (driver, fake) => {
      await expect(driver.start({ url: 'file:///fixture/nope' })).rejects.toThrow('Could not open')
      expect(fake.asked.filter(one => one.method === 'browsingContext.close')).toHaveLength(1)
    })
  })
})

describe('the look at a page', () => {
  it('reads the outline into elements, and narrows on request', async () => {
    await withPage(fakeBrowser(), async (driver) => {
      const look = await driver.observe(target(), { maxElements: 400 })
      expect(look.title).toBe('Fruit search')
      expect(look.location).toBe('file:///fixture/home')
      expect(look.truncated).toBe(false)
      expect(look.elements[0]).toEqual({
        ref: 'd1', role: 'textbox', name: 'search', value: 'apples', states: ['focused'],
        depth: 1, box: { x: 10, y: 20, width: 200, height: 30 }, clickable: true, editable: true,
      })
      expect(look.elements[1]).toEqual({
        ref: 'd2', role: 'button', name: 'Go', states: [], depth: 1,
        box: { x: 220, y: 20, width: 60, height: 30 }, clickable: true, editable: false,
      })
      expect(look.elements[2]?.box).toEqual({ x: 10, y: 70, width: 300, height: 40 })
      const within = await driver.observe(target(), { maxElements: 400, within: 'd2' })
      expect(within.elements.map(element => element.ref)).toEqual(['d2'])
      expect((await driver.observe(target(), { maxElements: 400, within: 'none' })).elements).toHaveLength(3)
    })
  })

  it('takes the whole page as a picture, sized from the picture itself', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      const look = await driver.observe(target(), { maxElements: 400, screenshot: true })
      expect(look.image?.width).toBe(4)
      expect(look.image?.height).toBe(2)
      const taken = fake.asked.find(one => one.method === 'browsingContext.captureScreenshot')
      expect(taken?.params).toEqual({ context: 'tab-1', origin: 'document' })
      const frame = await driver.frame(target())
      expect(frame.width).toBe(4)
      expect([...frame.data.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    })
  })

  it('refuses a page that answers the outline with something else', async () => {
    await withPage((_method, params) => {
      const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
      if (expression.includes('scrollWidth')) return { result: { type: 'string', value: JSON.stringify([100, 100]) } }
      if (expression.includes('data-dsh')) return { result: { type: 'number', value: 5 } }
      return { result: { type: 'string', value: 'ok' } }
    }, async (driver) => {
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('answered the outline with something else')
    })
  })
})

describe('the ways of clicking', () => {
  it('clicks an element by its tag, a position by the element under it, and the page by scrolling', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.click(target(), { ref: 'd2' })
      await driver.click(target(), { x: 40, y: 51 })
      await driver.click(target(), { scroll: 'down' })
      await driver.click(target(), { scroll: 'left' })
      const looks = fake.asked.filter(one => one.method === 'script.evaluate').map(one => String(one.params['expression']))
      expect(looks[0]).toContain('[data-dsh="d2"]')
      expect(looks[0]).toContain('.click()')
      expect(looks[1]).toContain('elementFromPoint')
      expect(looks[2]).toContain('window.scrollBy({"top":360})')
      expect(looks[3]).toContain('window.scrollBy({"left":-360})')
      await expect(driver.click(target(), {})).rejects.toThrow('A click needs an element, or x and y, or scroll.')
    })
  })

  it('says when the element is not on the page any more', async () => {
    await withPage(fakeBrowser(), async (driver) => {
      await expect(driver.click(target(), { ref: 'd9' })).rejects.toThrow('The element is not on the page any more.')
    })
  })
})

describe('the ways of typing and keys', () => {
  it('replaces an element\'s text, and posts plain text as key events', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.type(target(), 'hello world', 'd1')
      await driver.type(target(), 'hi', undefined)
      const looks = fake.asked.filter(one => one.method === 'script.evaluate').map(one => String(one.params['expression']))
      expect(looks[0]).toContain('[data-dsh="d1"]')
      expect(looks[0]).toContain('"hello world"')
      const keys = fake.asked.find(one => one.method === 'input.performActions')
      const steps = (keys?.params['actions'] as { actions: { type: string; value: string }[] }[] | undefined)?.[0]?.actions ?? []
      expect(steps.map(one => one.type)).toEqual(['keyDown', 'keyUp', 'keyDown', 'keyUp'])
      expect(steps.map(one => one.value)).toEqual(['h', 'h', 'i', 'i'])
    })
  })

  it('refuses an element that takes no text of its own', async () => {
    await withPage(fakeBrowser(), async (driver) => {
      await expect(driver.type(target(), 'x', 'd3')).rejects.toThrow('The element takes no text of its own.')
    })
  })

  it('presses combinations, and a modifier named alone', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.key(target(), 'Return')
      await driver.key(target(), 'ctrl+s')
      await driver.key(target(), 'shift')
      await driver.key(target(), 'F5')
      const pressed = keyActions(fake)
      expect(pressed[0]?.map(one => one.value)).toEqual(['\uE007', '\uE007'])
      expect(pressed[1]?.map(one => one.value)).toEqual(['\uE009', 's', 's', '\uE009'])
      expect(pressed[2]?.map(one => one.value)).toEqual(['\uE008', '\uE008'])
      expect(pressed[3]?.map(one => one.value)).toEqual(['\uE035', '\uE035'])
      await expect(driver.key(target(), 'hyper+t')).rejects.toThrow('is not a key or a modifier')
      await expect(driver.key(target(), 'F13')).rejects.toThrow('is not a key this route can send')
    })
  })
})

describe('the panel\'s input', () => {
  it('forwards the pointer through the page, the wheel through the scroll, and keys through the protocol', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.input(target(), { type: 'pointerMove', x: 10, y: 11 })
      await driver.input(target(), { type: 'pointerDown', x: 12, y: 13, button: 'middle' })
      await driver.input(target(), { type: 'pointerUp', x: 14, y: 15, button: 'right' })
      await driver.input(target(), { type: 'wheel', x: 0, y: 0, deltaX: -90, deltaY: 240 })
      await driver.input(target(), { type: 'keyDown', key: 'ctrl' })
      await driver.input(target(), { type: 'keyUp', key: 'a' })
      const looks = fake.asked.filter(one => one.method === 'script.evaluate').map(one => String(one.params['expression']))
      expect(looks[0]).toContain('mousemove')
      expect(looks[1]).toContain('mousedown')
      expect(looks[1]).toContain('button: 1')
      expect(looks[2]).toContain('mouseup')
      expect(looks[2]).toContain('button: 2')
      expect(looks[3]).toContain('window.scrollBy({"left":-90,"top":240})')
      const keys = keyActions(fake)
      expect(keys[0]).toEqual([{ type: 'keyDown', value: '\uE009' }])
      expect(keys[1]).toEqual([{ type: 'keyUp', value: 'a' }])
    })
  })
})

describe('the user\'s own operations and the life of a tab', () => {
  it('brings the tab forward when the user asks, and only then', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.show(target())
      expect(fake.asked.find(one => one.method === 'browsingContext.activate')?.params).toEqual({ context: 'tab-1' })
    })
  })

  it('answers alive while the browser lists the tab', async () => {
    await withPage(fakeBrowser(), async (driver) => {
      await expect(driver.alive(target())).resolves.toBe(true)
    })
    await withPage(method => method === 'browsingContext.getTree' ? { result: { contexts: [{ context: 'other' }] } } : { result: {} }, async (driver) => {
      await expect(driver.alive(target())).resolves.toBe(false)
    })
  })

  it('closes the tab when stopped, and everything of its own when disposed', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.stop(target())
      expect(fake.asked.find(one => one.method === 'browsingContext.close')?.params).toEqual({ context: 'tab-1' })
      await driver.dispose()
      expect(fake.asked.filter(one => one.method === 'session.end')).toHaveLength(1)
      await driver.dispose()
    })
  })

  it('loads a new page in the same tab', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.go(target(), 'file:///fixture/other')
      const navigated = fake.asked.filter(one => one.method === 'browsingContext.navigate')
      expect(navigated[0]?.params).toMatchObject({ context: 'tab-1', url: 'file:///fixture/other', wait: 'complete' })
    })
  })
})

describe('the browser of its own', () => {
  it('spawns a headless browser when no port is left, and runs against it', async () => {
    await withSpawned(async (driver) => {
      const started = await driver.start({ url: 'file:///fixture/home' })
      expect(started.width).toBe(1200)
      const look = await driver.observe(started, { maxElements: 400 })
      expect(look.title).toBe('Fake page')
    })
  })

  it('falls back to its own browser when the launcher\'s port answers nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-webdeaf-'))
    roots.push(root)
    const home = join(root, 'app-runner')
    mkdirSync(home, { recursive: true })
    // A port nothing listens on any more: the launcher's browser is gone.
    writeFileSync(join(home, 'browser-port'), '1')
    const log: string[] = []
    const driver = new WebPageDriver({
      home,
      browserPath: FIXTURE,
      spawn: (spec) => { const handle = nodeHandle(spec); children.push(handle); return handle },
      connectTimeoutMs: 3000,
      opTimeoutMs: 3000,
      log: (line) => { log.push(line) },
    })
    process.env.FAKE_BROWSER_SCRIPT = JSON.stringify({ fallback: 'page' })
    try {
      const started = await driver.start({ url: 'file:///fixture/home' })
      expect(started.place).toBeTruthy()
      expect(log.some(line => line.includes('not answering on port 1'))).toBe(true)
    } finally {
      delete process.env.FAKE_BROWSER_SCRIPT
      await driver.dispose().catch(() => {})
    }
  })

  it('refuses to start when this build carries no browser and no port is left', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-webnone-'))
    roots.push(root)
    const home = join(root, 'app-runner')
    mkdirSync(home, { recursive: true })
    const driver = new WebPageDriver({ home, spawn: () => { throw new Error('not spawned') } })
    try {
      await expect(driver.start({ url: 'file:///fixture/home' })).rejects.toThrow('No browser was found')
    } finally {
      await driver.dispose().catch(() => {})
    }
  })

  it('reports a browser that exits before it speaks', { timeout: 20_000 }, async () => {
    await withSpawned(async (driver) => {
      await expect(driver.start({ url: 'file:///fixture/home' })).rejects.toThrow('exited before it was ready')
    }, { exitImmediately: true })
  })

  it('gives up on a browser that never names a port', { timeout: 20_000 }, async () => {
    await withSpawned(async (driver) => {
      await expect(driver.start({ url: 'file:///fixture/home' })).rejects.toThrow('never reported a debugging port')
    }, { silent: true })
  })

  it('reports a browser whose port answers nothing', { timeout: 20_000 }, async () => {
    await withSpawned(async (driver) => {
      await expect(driver.start({ url: 'file:///fixture/home' })).rejects.toThrow('refused the debugging connection')
    }, { portOnly: true })
  })
})


it('reports a picture the browser refused, and maps an element that has no box', async () => {
  let captures = 0
  const noBox = JSON.stringify({
    title: 't', location: 'l', truncated: false,
    lines: [{ r: 'd1', role: 'button', n: 'Go', v: '', s: [], c: true, e: false, d: 0 }],
  })
  const fake = await FakeBidi.start((method, params) => {
    if (method === 'session.new') return { result: { sessionId: 's1' } }
    if (method === 'browsingContext.getTree') return { result: { contexts: [{ context: 'user' }] } }
    if (method === 'browsingContext.create') return { result: { context: 'tab-1' } }
    if (method === 'browsingContext.navigate') return { result: { url: typeof params['url'] === 'string' ? params['url'] : '' } }
    const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
    if (expression.includes('scrollWidth')) return { result: { type: 'string', value: JSON.stringify([800, 600]) } }
    if (expression.includes('data-dsh')) return { result: { type: 'string', value: noBox } }
    if (method === 'browsingContext.captureScreenshot') {
      captures += 1
      if (captures === 1) return { error: { code: 'unsafe', message: 'not while it is painting' } }
      return { result: {} }
    }
    return { result: { type: 'string', value: 'ok' } }
  })
  const root = mkdtempSync(join(tmpdir(), 'dsh-webpic-'))
  roots.push(root)
  const home = join(root, 'app-runner')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'browser-port'), String(portOf(fake.url)))
  const driver = new WebPageDriver({ home, spawn: () => { throw new Error('not spawned') }, connectTimeoutMs: 2000, opTimeoutMs: 2000 })
  try {
    const started = await driver.start({ url: 'file:///fixture/home' })
    // An element without a box of its own stays without one.
    const look = await driver.observe(started, { maxElements: 400 })
    expect(look.elements[0]?.box).toBeUndefined()
    await expect(driver.frame(started)).rejects.toThrow("Could not take the page's picture")
    await expect(driver.frame(started)).rejects.toThrow('The browser returned no picture.')
  } finally {
    await driver.dispose().catch(() => {})
    await fake.close()
  }
})

describe('the port files', () => {
  it('reads what the launcher wrote, and asks it for a port at its next start', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-webport-'))
    roots.push(root)
    expect(portFromLauncher(join(root, 'missing'))).toBeUndefined()
    writeFileSync(join(root, 'browser-port'), 'not a port')
    expect(portFromLauncher(root)).toBeUndefined()
    writeFileSync(join(root, 'browser-port'), '46123\n')
    expect(portFromLauncher(root)).toBe(46123)
    expect(requestLauncherPort(root)).toBe(true)
    expect(readFileSync(join(root, 'browser-port.requested'), 'utf8')).toBe('')
    // A file standing where the home would have to be: the request cannot be written.
    writeFileSync(join(root, 'blocker'), '')
    expect(requestLauncherPort(join(root, 'blocker', 'app-runner'))).toBe(false)
  })

  it('carries the bundled browser only where the archive has one', () => {
    // Beside the test runner there is no archive; the look-up stays defined and empty.
    expect(bundledBrowserPath(join(tmpdir(), 'node', 'bin', 'node'))).toBeUndefined()
    // An archive's own layout is recognized, on this platform's spelling.
    const root = mkdtempSync(join(tmpdir(), 'dsh-webarchive-'))
    roots.push(root)
    mkdirSync(join(root, 'node', 'bin'), { recursive: true })
    mkdirSync(join(root, 'browser', 'librewolf'), { recursive: true })
    const exe = join(root, 'browser', 'librewolf', process.platform === 'win32' ? join('LibreWolf', 'librewolf.exe') : 'AppRun')
    writeFileSync(exe, '')
    expect(bundledBrowserPath(join(root, 'node', 'bin', 'node'))).toBe(exe)
  })

  it('offers the page driver on this machine, wrapped in the table', () => {
    const table = webDrivers({ home: tmpdir(), spawn: () => { throw new Error('no') } })
    expect(table.page).toBeInstanceOf(Function)
  })
})


describe('the shapes and defaults', () => {
  it('falls back to the target when the page has no title, and reads a browser with no tabs at all', async () => {
    await withPage((method, params) => {
      if (method === 'browsingContext.getTree') return { result: { contexts: [] } }
      if (method === 'browsingContext.create') return { result: { context: 'tab-1' } }
      const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
      if (expression.includes('scrollWidth')) return { result: { type: 'string', value: JSON.stringify([100, 50]) } }
      if (expression.includes('[data-dsh="d9"]')) return { result: { type: 'string', value: 'gone' } }
      if (expression.includes("querySelector('[data-dsh=") || expression.includes('elementFromPoint')) return { result: { type: 'string', value: 'ok' } }
      if (expression.includes('data-dsh')) {
        const noTitle = JSON.parse(OUTLINE) as { title: string }
        noTitle.title = ''
        return { result: { type: 'string', value: JSON.stringify(noTitle) } }
      }
      return { result: { type: 'string', value: 'ok' } }
    }, async (driver, fake) => {
      // A browser that lists no tab: the new one is created without an anchor.
      const started = await driver.start({ url: 'file:///fixture/home' })
      const created = fake.asked.find(one => one.method === 'browsingContext.create')
      expect(created?.params).toEqual({ type: 'tab', background: true })
      const look = await driver.observe(started, { maxElements: 400 })
      expect(look.title).toBe(started.id)
    })
  })

  it('refuses a browser that names no tab, and a look whose default timeouts are the driver\'s own', async () => {
    await withPage((method, params) => {
      if (method === 'browsingContext.create') return { result: {} }
      if (method === 'browsingContext.navigate') return { error: { code: 'x', message: 'no' } }
      const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
      if (expression.includes('scrollWidth')) return { result: { type: 'string', value: JSON.stringify([100, 50]) } }
      if (expression.includes('data-dsh')) return { result: { type: 'string', value: OUTLINE } }
      return { result: { type: 'string', value: 'ok' } }
    }, async (driver, fake) => {
      await expect(driver.start({ url: 'file:///fixture/home' })).rejects.toThrow('The browser named no tab for the page.')
      // A go that the browser refuses, and the alive catch when the connection is gone.
      await expect(driver.go(target(), 'file:///fixture/other')).rejects.toThrow('Could not open')
      await driver.dispose()
      await expect(driver.alive(target())).resolves.toBe(false)
      void fake
    })
  })

  it('covers the wheel and pointer spellings the panel sends', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.click(target(), { scroll: 'up' })
      await driver.click(target(), { scroll: 'right' })
      await driver.input(target(), { type: 'pointerDown', x: 1, y: 2, button: 'right' })
      await driver.input(target(), { type: 'pointerUp', x: 3, y: 4, button: 'left' })
      await driver.input(target(), { type: 'keyUp', key: 'ctrl+shift+a' })
      const looks = fake.asked.filter(one => one.method === 'script.evaluate').map(one => String(one.params['expression']))
      expect(looks[0]).toContain('window.scrollBy({"top":-360})')
      expect(looks[1]).toContain('window.scrollBy({"left":360})')
      expect(looks[2]).toContain('mousedown')
      expect(looks[2]).toContain('button: 2')
      expect(looks[3]).toContain('mouseup')
      const keys = keyActions(fake)
      expect(keys[0]).toEqual([
        { type: 'keyUp', value: 'a' },
        { type: 'keyUp', value: '\uE008' },
        { type: 'keyUp', value: '\uE009' },
      ])
    })
  })

  it('lets a dead browser go when it is disposed', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.start({ url: 'file:///fixture/home' })
      await fake.close()
      // Every close, the session, and the socket meet a dead browser; none of it throws.
      await driver.dispose()
    })
  })

  it('closes a spawned browser at dispose, and leaves a launcher\'s alone', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.start({ url: 'file:///fixture/home' })
      await driver.dispose()
      // Every tab opened, then the session, then the socket.
      expect(fake.asked.filter(one => one.method === 'browsingContext.close')).toHaveLength(1)
      expect(fake.asked.filter(one => one.method === 'session.end')).toHaveLength(1)
      await driver.dispose()
    })
  })
})


describe('the outline reader', () => {
  it('refuses every shape the page is not allowed to answer with', () => {
    const element = { r: 'd1', role: 'button', n: 'Go', v: '', s: [] as string[], b: [1, 2, 3, 4], c: true, e: false, d: 0 }
    const outline = (over: Record<string, unknown> = {}): unknown => JSON.stringify({
      title: 't', location: 'l', truncated: false,
      lines: [{ ...element, ...over }],
    })
    expect(readOutline(outline()).elements).toHaveLength(1)
    expect(readerSafe(() => readOutline(5))).toBe('the page answered the outline with something else')
    expect(readerSafe(() => readOutline('not json'))).toBe('the page answered the outline with something that is not JSON')
    expect(readerSafe(() => readOutline('[1]'))).toBe('the outline is not an object')
    expect(readerSafe(() => readOutline(JSON.stringify({})))).toBe('the outline carries no lines')
    expect(readerSafe(() => readOutline(JSON.stringify({ title: 't', location: 'l', truncated: false, lines: [7] })))).toBe('the outline carries an entry that is not an element')
    expect(readerSafe(() => readOutline(outline({ role: undefined })))).toContain('role')
    expect(readerSafe(() => readOutline(outline({ s: 'no' })))).toBe('the element carries no s list')
    expect(readerSafe(() => readOutline(outline({ s: [7] })))).toBe('an element carries a state that is not a word')
    expect(readerSafe(() => readOutline(outline({ b: [1, 2, 3] })))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readOutline(outline({ b: [1, 2, 3, 'x'] })))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readOutline(outline({ b: [1, 2, 3, 4, 5] })))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readOutline(outline({ b: [1, 2, 3, Number.NaN] })))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readOutline(outline({ v: 7 })))).toBe('the element carries a v that is not a text')
    expect(readerSafe(() => readOutline(JSON.stringify({ location: 'l', truncated: false, lines: [] })))).toContain('title')
    expect(readerSafe(() => readOutline(JSON.stringify({ title: 't', truncated: false, lines: [] })))).toContain('location')
    expect(readerSafe(() => readOutline(JSON.stringify({ title: 't', location: 'l', lines: [] })))).toContain('truncated')
    // The empty value is left out of the element entirely.
    expect('value' in readOutline(outline()).elements[0]!).toBe(false)
  })
})


describe('the odd answers of a browser', () => {
  it('reports refusals the page and the browser make, and reads a browser without its timeout named', async () => {
    const fake = await FakeBidi.start((method, params) => {
      if (method === 'session.new') return { result: { sessionId: 's1' } }
      if (method === 'browsingContext.getTree') return { result: { contexts: [{ context: 'user' }] } }
      if (method === 'browsingContext.create') return { result: { context: 'tab-1' } }
      if (method === 'browsingContext.navigate') return { result: { url: typeof params['url'] === 'string' ? params['url'] : '' } }
      if (method === 'input.performActions') return { error: { code: 'unsafe', message: 'the browser refused the keys' } }
      const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
      if (expression.includes('scrollWidth')) return { result: { type: 'number', value: 5 } }
      if (expression.includes('script broke')) return { error: { code: 'javascript error', message: 'the script threw' } }
      if (expression.includes('elementFromPoint')) return { result: { type: 'string', value: 'other' } }
      if (expression.includes('[data-dsh="d1"]')) return { error: { code: 'javascript error', message: 'the script threw' } }
      if (expression.includes("querySelector('[data-dsh=")) return { result: { type: 'string', value: 'ok' } }
      return { result: { type: 'string', value: 'ok' } }
    })
    const root = mkdtempSync(join(tmpdir(), 'dsh-webodd-'))
    roots.push(root)
    const home = join(root, 'app-runner')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'browser-port'), String(portOf(fake.url)))
    // No opTimeoutMs: the driver's own default answers for every call.
    const driver = new WebPageDriver({ home, spawn: () => { throw new Error('not spawned') }, connectTimeoutMs: 2000 })
    const nowhere: DriverTarget = { id: 'tab-1', width: 1, height: 1, place: '' }
    try {
      const started = await driver.start({ url: 'file:///fixture/home' })
      expect(started.width).toBe(1280)
      // A page script that throws, and one that answers neither yes nor no.
      await expect(driver.click(started, { x: 5, y: 5 })).rejects.toThrow('The page did not do the action.')
      await expect(driver.click(started, { ref: 'd1' })).rejects.toThrow('The page refused the action')
      // A key route the browser refuses, and one it never answers.
      await expect(driver.key(started, 'Return')).rejects.toThrow('The page did not take the keys')
      // A target whose place is gone.
      await expect(driver.observe(nowhere, { maxElements: 10 })).rejects.toThrow('The tab of the page is gone.')
      // alive meets a browser that is gone: quiet false.
      await driver.dispose()
      await expect(driver.alive(started)).resolves.toBe(false)
    } finally {
      await driver.dispose().catch(() => {})
      await fake.close()
    }
  })

  it('holds several keys of a combination down on the way in', async () => {
    await withPage(fakeBrowser(), async (driver, fake) => {
      await driver.input(target(), { type: 'keyDown', key: 'ctrl+shift+a' })
      const keys = keyActions(fake)
      expect(keys[0]).toEqual([
        { type: 'keyDown', value: '\uE009' },
        { type: 'keyDown', value: '\uE008' },
        { type: 'keyDown', value: 'a' },
      ])
    })
  })
})


describe('the ways a browser refuses its own work', () => {
  it('reports a picture it could not take, keys it never answered, and closes that fail', async () => {
    let closes = 0
    const fake = await FakeBidi.start((method, _params) => {
      if (method === 'session.new') return { result: { sessionId: 's1' } }
      if (method === 'browsingContext.getTree') return { result: { contexts: [{ context: 'user' }] } }
      if (method === 'browsingContext.create') return { result: { context: 'tab-1' } }
      if (method === 'browsingContext.navigate') return { error: { code: 'x', message: 'no' } }
      if (method === 'browsingContext.close') { closes += 1; return { error: { code: 'gone', message: 'already gone' } } }
      if (method === 'browsingContext.captureScreenshot') return { result: {} }
      if (method === 'input.performActions') return { result: {}, delayMs: 10_000 }
      return { result: {} }
    })
    const root = mkdtempSync(join(tmpdir(), 'dsh-webrefuse-'))
    roots.push(root)
    const home = join(root, 'app-runner')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'browser-port'), String(portOf(fake.url)))
    const driver = new WebPageDriver({ home, spawn: () => { throw new Error('not spawned') }, connectTimeoutMs: 2000, opTimeoutMs: 400 })
    const tab: DriverTarget = { id: 'tab-1', width: 1, height: 1, place: 'tab-1' }
    try {
      await expect(driver.start({ url: 'file:///fixture/home' })).rejects.toThrow('Could not open')
      // The failed start's abandoned tab met a close that failed too.
      expect(closes).toBe(1)
      await expect(driver.frame(tab)).rejects.toThrow('The browser returned no picture.')
      await expect(driver.key(tab, 'Return')).rejects.toThrow('did not answer within 400 ms')
    } finally {
      await driver.dispose().catch(() => {})
      await fake.close()
    }
  })

  it('reads an element that reports no box of its own', async () => {
    const noBox = JSON.stringify({
      title: 't', location: 'l', truncated: false,
      lines: [{ r: 'd1', role: 'button', n: 'Go', v: '', s: [], c: true, e: false, d: 0 }],
    })
    const outline = readOutline(noBox)
    expect(outline.elements[0]?.box).toBeUndefined()
    expect('box' in (outline.elements[0] ?? {})).toBe(false)
  })
})

describe('against the real bundled browser', () => {
  // The extracted archive's LibreWolf, wherever it sits; the suite runs
  // where the browser runs, and skips everywhere else.
  const browser = process.env.DSLRH_BROWSER
    ?? ['/workspaces/devpod/DSH/dsh-linux-x64/DSLRH-Linux/browser/librewolf/AppRun'].find(path => existsSync(path))

  /**
   * Performs the WebSocket handshake by hand, and reports how the browser
   * answered: `upgraded` when it took the connection, the status otherwise.
   */
  function handshake(port: number, headers: Record<string, string>): Promise<string> {
    return new Promise((resolve, reject) => {
      const asked = request({ host: '127.0.0.1', port, path: '/session', headers })
      asked.setTimeout(15_000, () => { asked.destroy(); resolve('no answer within 15 s') })
      asked.on('upgrade', (_res, socket) => { socket.destroy(); resolve('upgraded') })
      asked.on('response', (res) => { res.resume(); resolve(`status ${String(res.statusCode)}`) })
      asked.on('error', (error: unknown) => { reject(error instanceof Error ? error : new Error(String(error))) })
      asked.end()
    })
  }

  it('refuses a handshake that carries a foreign Origin, and takes a clean one', { timeout: 120_000 }, async () => {
    if (browser === undefined) return
    // The browser stands alone here, so the gate is read off its own answers.
    const profile = mkdtempSync(join(tmpdir(), 'dsh-weborigin-'))
    roots.push(profile)
    const spawned = nodeHandle({
      argv: [browser, '-no-remote', '-profile', profile, '-headless', '--remote-debugging-port', '0', 'about:blank'],
      cwd: tmpdir(),
      stdio: { stdin: 'ignore', stdout: { maxBytes: 16_000 }, stderr: { maxBytes: 16_000 } },
      graceMs: 1000,
    })
    children.push(spawned)
    const deadline = Date.now() + 60_000
    let port: number | undefined
    while (Date.now() < deadline && port === undefined) {
      const said = `${spawned.collected.stdout?.readFrom(0).text ?? ''}${spawned.collected.stderr?.readFrom(0).text ?? ''}`
      const found = said.match(/listening on ws:\/\/127\.0\.0\.1:(\d+)/)
      port = found === null ? undefined : Number(found[1])
      if (port === undefined) {
        const outcome = await Promise.race([spawned.done.then(gone => `exited ${gone.exitCode}`), new Promise<'running'>((resolve) => { setTimeout(() => { resolve('running') }, 300) })])
        if (outcome !== 'running') {
          console.log('the origin browser died:', outcome, spawned.collected.stderr?.readFrom(0).text.slice(-800))
          break
        }
      }
    }
    if (port === undefined) {
      console.log('the origin browser said:', `${spawned.collected.stdout?.readFrom(0).text ?? ''}${spawned.collected.stderr?.readFrom(0).text ?? ''}`.slice(-800))
    }
    expect(port, 'the browser never named a port').toBeGreaterThan(0)
    // The clean handshake goes first: after a refusal the agent answers
    // nothing more, so the gate is read second, against a working endpoint.
    const clean = await handshake(port, {
      Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'x3JJHMbDL1EzLkh9GBhXDw==', 'Sec-WebSocket-Version': '13',
    })
    expect(clean, 'the endpoint must answer a clean handshake').toBe('upgraded')
    const foreign = await handshake(port, {
      Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Key': 'x3JJHMbDL1EzLkh9GBhXDw==', 'Sec-WebSocket-Version': '13',
      Origin: 'https://example.com',
    })
    expect(foreign, 'a foreign Origin must be refused with a status, not an upgrade').toMatch(/^status \d+$/)
  })
})
