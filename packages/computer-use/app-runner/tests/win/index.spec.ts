/**
 * The Windows driver against a fake helper: the compile-and-spawn pipeline is
 * the real one — the test's `csc.exe` builds a shim that runs the fake, and
 * the driver talks to it over the pipes. Start and its window wait, the tree
 * and its boxes, the element and posted routes of click, type and key, the
 * panel's input, the user's show and hide, the capture, and every way the
 * helper can fail, fall silent, or speak a line the driver cannot read.
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { WindowsAppDriver, windowsDrivers, type WindowsDriverOptions } from '../../src/win/index.ts'
import { HELPER_REFERENCES } from '../../src/win/helper-source.ts'
import type { DriverTarget } from '../../src/driver.ts'

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-helper.mjs')
const GAC = 'v4.0_4.0.0.0__31bf3856ad364e35'

const roots: string[] = []
const children: SubprocessHandle[] = []

afterEach(async () => {
  for (const child of children.splice(0)) child.terminate()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A window as the helper lists one. */
function win(hwnd: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { hwnd, title: 'Notepad', x: 10, y: 20, w: 300, h: 200, visible: true, ...over }
}

/** A `windows` reply step, as the helper sends one. */
function wins(...windows: Record<string, unknown>[]): Record<string, unknown> {
  return { result: { windows } }
}

/** One element of the tree, as the helper reads it. */
interface TreeElement {
  ref: string
  role: string
  name: string
  value?: string
  states: string[]
  depth: number
  box?: number[]
  clickable: boolean
  editable: boolean
}

/** A tree as the helper reads one. */
const TREE: { window: { title: string; x: number; y: number; w: number; h: number }; truncated: boolean; elements: TreeElement[] } = {
  window: { title: 'Notepad', x: 10, y: 20, w: 300, h: 200 },
  truncated: false,
  elements: [
    { ref: 'uia-1', role: 'button', name: 'OK', states: ['disabled'], depth: 1, box: [15.4, 25.4, 100, 30], clickable: true, editable: false },
    { ref: 'uia-2', role: 'edit', name: '', value: 'hello', states: ['focused'], depth: 1, box: [15, 60, 270, 30], clickable: false, editable: true },
    { ref: 'uia-3', role: 'list', name: '', states: ['collapsed', 'checked'], depth: 0, clickable: false, editable: false },
  ],
}

/** A target, as a start left one. */
function target(place = '111'): DriverTarget {
  return { id: 'win-4242', pid: 4242, width: 300, height: 200, place }
}

/** A rig: one home, one Windows directory with a compiler that builds the shim, one driver. */
function rig(
  script: object,
  options: Partial<WindowsDriverOptions> = {},
  spawn?: (spec: SubprocessSpawnSpec) => SubprocessHandle,
  without: readonly string[] = [],
): {
  driver: WindowsAppDriver
  log: string[]
  requests: string
  root: string
} {
  const root = mkdtempSync(join(tmpdir(), 'dsh-win-'))
  roots.push(root)
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const windir = join(root, 'windir')
  const framework = join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  mkdirSync(framework, { recursive: true })
  for (const name of HELPER_REFERENCES.gac) {
    mkdirSync(join(windir, 'Microsoft.NET', 'assembly', 'GAC_MSIL', name, GAC), { recursive: true })
    writeFileSync(join(windir, 'Microsoft.NET', 'assembly', 'GAC_MSIL', name, GAC, `${name}.dll`), 'assembly')
  }
  mkdirSync(join(framework, 'WPF'), { recursive: true })
  for (const name of HELPER_REFERENCES.wpf) writeFileSync(join(framework, 'WPF', `${name}.dll`), 'assembly')
  const requests = join(root, 'requests.log')
  const scriptJson = JSON.stringify(script)
  if (scriptJson.includes("'")) throw new Error('the test script carries an apostrophe')
  const shim = join(framework, 'shim.sh')
  writeFileSync(shim, `#!/bin/sh\nexec node "${FIXTURE}" '${scriptJson}' '${requests}'\n`)
  chmodSync(shim, 0o755)
  const csc = join(framework, 'csc.exe')
  const copy = 'cp "' + shim + '" "${a#/out:}" && chmod 755 "${a#/out:}"'
  writeFileSync(csc, '#!/bin/sh\nfor a in "$@"; do case "$a" in /out:*) ' + copy + ';; esac; done\nexit 0\n')
  chmodSync(csc, 0o755)
  const log: string[] = []
  const driver = new WindowsAppDriver({
    home,
    ...(!without.includes('windir') ? { windir } : {}),
    ...(!without.includes('source') ? { source: 'the test helper source' } : {}),
    spawn: spawn ?? ((spec) => { const handle = nodeHandle(spec); children.push(handle); return handle }),
    ...(!without.includes('windowTimeoutMs') ? { windowTimeoutMs: 1500 } : {}),
    ...(!without.includes('opTimeoutMs') ? { opTimeoutMs: 2000 } : {}),
    ...(!without.includes('log') ? { log: (line: string) => { log.push(line) } } : {}),
    ...options,
  })
  return { driver, log, requests, root }
}

/** One spawner over a real Node child, shaped as the subprocess seam takes it. */
function nodeHandle(spec: SubprocessSpawnSpec): SubprocessHandle {
  const child = nodeSpawn(spec.argv[0] ?? '', spec.argv.slice(1), { cwd: spec.cwd })
  let said = ''
  child.stderr?.on('data', (chunk) => { said += String(chunk) })
  return {
    pid: child.pid,
    stdin: child.stdin ?? undefined,
    stdout: child.stdout ?? undefined,
    stderr: child.stderr ?? undefined,
    control: undefined,
    collected: {
      stderr: { readFrom: (from: number) => ({ text: said.slice(from), nextOffset: Math.max(from, said.length), lossy: false }) },
    },
    terminate: () => { child.kill() },
    waitForExit: async () => true,
    done: new Promise((resolve) => {
      child.once('exit', (code, signal) => { resolve({ exitCode: code, signal }) })
    }),
  }
}

/** A handle over bare streams, for the failure shapes no real child makes. */
function streamHandle(over: Partial<SubprocessHandle> = {}): SubprocessHandle {
  const stdout = new Readable({ read() {} })
  let end: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void = () => {}
  const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => { end = resolve })
  const handle: SubprocessHandle = {
    pid: 1,
    stdin: new Writable(),
    stdout,
    stderr: undefined,
    control: undefined,
    collected: {},
    terminate: () => { end({ exitCode: null, signal: 'SIGTERM' }) },
    waitForExit: async () => true,
    done,
    ...over,
  }
  return handle
}

/** The requests the fake helper received, without their numbers. */
function sent(requests: string): { op: string; args: Record<string, unknown> }[] {
  return readFileSync(requests, 'utf8').trim().split('\n').filter(line => line.length > 0).map((line) => {
    const asked = JSON.parse(line) as { op: string; args: Record<string, unknown> }
    return { op: asked.op, args: asked.args }
  })
}

/** Runs one test against its rig, and takes the helper down after. */
async function withDriver<T>(
  script: object,
  run: (driver: WindowsAppDriver, log: string[], requests: string) => Promise<T>,
  options: Partial<WindowsDriverOptions> = {},
  spawn?: (spec: SubprocessSpawnSpec) => SubprocessHandle,
  without: readonly string[] = [],
): Promise<T> {
  const made = rig(script, options, spawn, without)
  try {
    return await run(made.driver, made.log, made.requests)
  } finally {
    await made.driver.dispose().catch(() => {})
  }
}

const START: object = { byOp: { launch: [{ result: { pid: 4242 } }], windows: [{ result: { windows: [] } }, wins(win(111))] } }

describe('the start of a program', () => {
  it('launches hidden, waits for the first window, and takes it as the target', async () => {
    await withDriver(START, async (driver, _log, requests) => {
      const target = await driver.start({ command: 'notepad.exe', args: ['a.txt'], cwd: '/tmp' })
      expect(target).toEqual({ id: 'win-4242', pid: 4242, width: 300, height: 200, place: '111' })
      const asked = sent(requests)
      expect(asked[0]).toEqual({ op: 'launch', args: { command: 'notepad.exe', args: ['a.txt'], cwd: '/tmp' } })
      expect(asked[1]).toEqual({ op: 'windows', args: { pid: 4242 } })
    })
  })

  it('refuses a page, and a commandless start, before anything is compiled', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.start({ url: 'https://example.invalid' })).rejects.toThrow('Opening web pages is not available')
      await expect(driver.start({})).rejects.toThrow('A program needs a command.')
    })
  })

  it('closes a program that never shows a window, and says so', async () => {
    await withDriver(
      { fallback: { result: { windows: [] } }, byOp: { launch: [{ result: { pid: 4242 } }] } },
      async (driver, _log, requests) => {
        await expect(driver.start({ command: 'sleepy.exe' })).rejects.toThrow(
          /ran but showed no window.*launcher or wrapper.*real GUI executable.*app_start \{ url \}/s,
        )
        expect(sent(requests).map(asked => asked.op)).toContain('close')
      },
      { windowTimeoutMs: 300 },
    )
  })

  it('waits past a console wrapper for the child GUI window, never targeting the console', async () => {
    const script = {
      byOp: {
        launch: [{ result: { pid: 4242 } }],
        windows: [wins(win(80, { title: 'cmd.exe', console: true })), wins(win(111, { title: 'DSLRH' }))],
      },
    }
    await withDriver(script, async (driver) => {
      const started = await driver.start({ command: 'dsh-gui.cmd' })
      expect(started.place).toBe('111')
      expect(started.pid).toBe(4242)
    }, { windowTimeoutMs: 1000 })
  })

  it('explains a console-only launcher instead of returning its cmd window', async () => {
    const script = {
      byOp: { launch: [{ result: { pid: 4242 } }] },
      fallback: wins(win(80, { title: 'cmd.exe', console: true })),
    }
    await withDriver(script, async (driver) => {
      await expect(driver.start({ command: 'dsh-gui.cmd' })).rejects.toThrow(
        /showed only a console window.*launcher or wrapper.*real GUI executable.*app_start \{ url \}/s,
      )
    }, { windowTimeoutMs: 250 })
  })

  it('refuses a launch the system published no process id for', async () => {
    await withDriver({ byOp: { launch: [{ result: { pid: 0 } }] } }, async (driver) => {
      await expect(driver.start({ command: 'ghost.exe' })).rejects.toThrow('published no process id')
    })
  })

  it('works with the driver\'s own default timeouts', { timeout: 10_000 }, async () => {
    // The window arrives on the first poll, so the defaults never delay anything.
    await withDriver({ byOp: { launch: [{ result: { pid: 4242 } }], windows: [wins(win(111))] } }, async (driver) => {
      const started = await driver.start({ command: 'notepad.exe' })
      expect(started.place).toBe('111')
    }, {}, undefined, ['windowTimeoutMs', 'opTimeoutMs'])
  })

  it('carries on when the close of a windowless program fails', async () => {
    await withDriver(
      {
        byOp: {
          launch: [{ result: { pid: 4242 } }],
          close: [{ error: 'the process is gone' }],
        },
        fallback: { result: { windows: [] } },
      },
      async (driver) => {
        await expect(driver.start({ command: 'sleepy.exe' })).rejects.toThrow('ran but showed no window')
      },
      { windowTimeoutMs: 300 },
    )
  })
})

describe('the look at a program', () => {
  it('reads the tree, moves the boxes into window pixels, and narrows on request', async () => {
    await withDriver({ fallback: { result: TREE } }, async (driver) => {
      const look = await driver.observe(target(), { maxElements: 400 })
      expect(look.title).toBe('Notepad')
      expect(look.truncated).toBe(false)
      expect(look.elements[0]).toEqual({
        ref: 'uia-1', role: 'button', name: 'OK', states: ['disabled'], depth: 1,
        box: { x: 5, y: 5, width: 100, height: 30 }, clickable: true, editable: false,
      })
      expect(look.elements[1]).toMatchObject({ value: 'hello', states: ['focused'], editable: true })
      // The collapsed state is the helper's own word; the observation carries only the shared ones.
      expect(look.elements[2]?.states).toEqual(['checked'])
      const within = await driver.observe(target(), { maxElements: 400, within: 'uia-2' })
      expect(within.elements.map(element => element.ref)).toEqual(['uia-2'])
      const elsewhere = await driver.observe(target(), { maxElements: 400, within: 'uia-none' })
      expect(elsewhere.elements).toHaveLength(3)
    })
  })

  it('says when the helper left elements out', async () => {
    await withDriver({ byOp: { read: [{ result: { ...TREE, truncated: true } }] } }, async (driver) => {
      expect((await driver.observe(target(), { maxElements: 400 })).truncated).toBe(true)
    })
  })

  it('takes the window as a picture, through the encoder', async () => {
    const bgra = Buffer.alloc(4 * 4 * 2, 7)
    const capture = { width: 4, height: 2, bgra: bgra.toString('base64') }
    await withDriver({ byOp: { read: [{ result: TREE }], capture: [{ result: capture }, { result: capture }] } }, async (driver) => {
      const frame = await driver.frame(target())
      expect(frame.width).toBe(4)
      expect(frame.height).toBe(2)
      expect([...frame.data.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const look = await driver.observe(target(), { maxElements: 400, screenshot: true })
      expect(look.image?.width).toBe(4)
    })
  })

  it('refuses a tree that does not have the shapes the helper promised', async () => {
    const broken = (over: Record<string, unknown>): object => ({
      byOp: { read: [{ result: { window: TREE.window, truncated: false, elements: [{ role: 'button', name: 'OK', states: [], depth: 1, clickable: true, editable: false, ...over }] } }] },
    })
    await withDriver(broken({}), async (driver) => {
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('carries no ref')
    })
    await withDriver(broken({ ref: 5 }), async (driver) => {
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('not a text')
    })
    await withDriver(broken({ ref: 'uia-1', box: [1, 2, 3] }), async (driver) => {
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('not four numbers')
    })
    await withDriver({ byOp: { read: [{ result: { elements: [], truncated: false } }] } }, async (driver) => {
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('carries no window')
    })
  })

  it('refuses to read a target whose window is not named', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.observe({ id: 'win-1', width: 1, height: 1 }, { maxElements: 10 })).rejects.toThrow('The window of the program is gone.')
    })
  })

  it('names the target when the window carries no title', async () => {
    const untitled = { ...TREE, window: { ...TREE.window, title: '' } }
    await withDriver({ byOp: { read: [{ result: untitled }] } }, async (driver) => {
      const look = await driver.observe(target(), { maxElements: 10 })
      expect(look.title).toBe('win-4242')
    })
  })
})

describe('the ways of clicking', () => {
  it('clicks an element through its action, a position through posted messages, the wheel through its directions', async () => {
    await withDriver({ fallback: { result: { windows: [win(111)] } } }, async (driver, _log, requests) => {
      await driver.click(target(), { ref: 'uia-1' })
      await driver.click(target(), { x: 40.6, y: 50.2 })
      await driver.click(target(), { scroll: 'down' })
      await driver.click(target(), { scroll: 'right' })
      await driver.click(target(), { scroll: 'up' })
      await driver.click(target(), { scroll: 'left' })
      const asked = sent(requests)
      expect(asked[0]).toEqual({ op: 'invoke', args: { hwnd: 111, ref: 'uia-1' } })
      expect(asked[1]).toEqual({ op: 'mouse', args: { hwnd: 111, kind: 'down', x: 41, y: 50, button: 'left' } })
      expect(asked[2]).toEqual({ op: 'mouse', args: { hwnd: 111, kind: 'up', x: 41, y: 50, button: 'left' } })
      // A wheel click asks for the window first, then rolls at its center.
      expect(asked[3]).toEqual({ op: 'windows', args: { pid: 4242 } })
      expect(asked[4]).toEqual({ op: 'mouse', args: { hwnd: 111, kind: 'wheel', x: 150, y: 100, delta: -360 } })
      // Every further wheel click asks again, then rolls: right and up take the positive notch, left the negative.
      expect(asked[5]).toEqual({ op: 'windows', args: { pid: 4242 } })
      expect(asked[6]?.args).toMatchObject({ kind: 'wheel', delta: 360, horizontal: true })
      expect(asked[8]?.args).toMatchObject({ kind: 'wheel', delta: 360 })
      expect(asked[10]?.args).toMatchObject({ kind: 'wheel', delta: -360, horizontal: true })
    })
  })

  it('uses another of the program\'s windows when the primary is not on the list', async () => {
    // Each scroll click consumes one reply: the same unlisted window, then a
    // visible one beside it, then the same again, then an empty list.
    const unlisted = win(555, { visible: false, w: 200, h: 100 })
    const withVisible = wins(unlisted, win(777, { w: 400, h: 300 }))
    await withDriver(
      {
        byOp: {
          windows: [wins(unlisted), withVisible, wins(unlisted), wins(unlisted), wins()],
        },
      },
      async (driver, _log, requests) => {
        await driver.click(target('111'), { scroll: 'down' })
        // No window of the list matches the place, none is visible: the first on the list is used.
        expect(sent(requests)[1]?.args).toMatchObject({ kind: 'wheel', x: 100, y: 50 })
        await driver.click(target('111'), { scroll: 'down' })
        // The visible one is preferred when the place still matches nothing.
        expect(sent(requests)[3]?.args).toMatchObject({ kind: 'wheel', x: 200, y: 150 })
        // A target without a process asks after process 0, and finds the same windows.
        await driver.click({ id: 'win-4242', width: 300, height: 200, place: '111' }, { scroll: 'down' })
        await driver.click(target('111'), { scroll: 'down' })
        await expect(driver.click(target('111'), { scroll: 'down' })).rejects.toThrow('The window of the program is gone.')
      },
    )
  })

  it('refuses a click with nothing to click', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.click(target(), {})).rejects.toThrow('A click needs an element, or x and y, or scroll.')
    })
  })
})

describe('the ways of typing and keys', () => {
  it('replaces an element\'s text, posts plain text, and posts combinations', async () => {
    await withDriver({}, async (driver, _log, requests) => {
      await driver.type(target(), 'hello', 'uia-2')
      await driver.type(target(), 'plain', undefined)
      await driver.key(target(), 'ctrl+s')
      await driver.key(target(), 'Return')
      await driver.key(target(), 'shift+F5')
      await driver.key(target(), 'alt+F4')
      await driver.key(target(), 'win+d')
      await driver.key(target(), 'shift')
      const asked = sent(requests)
      expect(asked[0]).toEqual({ op: 'setvalue', args: { hwnd: 111, ref: 'uia-2', text: 'hello' } })
      expect(asked[1]).toEqual({ op: 'keys', args: { hwnd: 111, text: 'plain' } })
      expect(asked[2]).toEqual({ op: 'key', args: { hwnd: 111, key: 's', ctrl: true } })
      expect(asked[3]).toEqual({ op: 'key', args: { hwnd: 111, key: 'Return' } })
      expect(asked[4]).toEqual({ op: 'key', args: { hwnd: 111, key: 'F5', shift: true } })
      expect(asked[5]).toEqual({ op: 'key', args: { hwnd: 111, key: 'F4', alt: true } })
      expect(asked[6]).toEqual({ op: 'key', args: { hwnd: 111, key: 'd', logo: true } })
      expect(asked[7]).toEqual({ op: 'key', args: { hwnd: 111, key: 'Shift' } })
    })
  })

  it('refuses a combination whose modifier is not one this build can post', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.key(target(), 'hyper+t')).rejects.toThrow('is not a key or a modifier')
    })
  })
})

describe('the panel\'s input', () => {
  it('forwards the pointer, the wheel, and keys with their phases', async () => {
    await withDriver({}, async (driver, _log, requests) => {
      await driver.input(target(), { type: 'pointerMove', x: 10, y: 11 })
      await driver.input(target(), { type: 'pointerDown', x: 10, y: 11, button: 'middle' })
      await driver.input(target(), { type: 'pointerUp', x: 10, y: 11, button: 'right' })
      await driver.input(target(), { type: 'wheel', x: 0, y: 0, deltaX: 120, deltaY: 0 })
      await driver.input(target(), { type: 'wheel', x: 0, y: 0, deltaX: 0, deltaY: -120 })
      await driver.input(target(), { type: 'wheel', x: 0, y: 0, deltaX: -240, deltaY: 240 })
      await driver.input(target(), { type: 'keyDown', key: 'ctrl' })
      await driver.input(target(), { type: 'keyDown', key: 'ctrl+a' })
      await driver.input(target(), { type: 'keyUp', key: 'a' })
      await driver.input(target(), { type: 'keyUp', key: 'Win' })
      await driver.input(target(), { type: 'keyDown', key: 'ctrl+shift+a' })
      await driver.input(target(), { type: 'keyUp', key: 'alt+q' })
      await driver.input(target(), { type: 'keyDown', key: 'win+r' })
      const asked = sent(requests).map(one => one.args)
      expect(asked[0]).toEqual({ hwnd: 111, kind: 'move', x: 10, y: 11 })
      expect(asked[1]).toEqual({ hwnd: 111, kind: 'down', x: 10, y: 11, button: 'middle' })
      expect(asked[2]).toEqual({ hwnd: 111, kind: 'up', x: 10, y: 11, button: 'right' })
      expect(asked[3]).toEqual({ hwnd: 111, kind: 'wheel', x: 0, y: 0, delta: 120, horizontal: true })
      expect(asked[4]).toEqual({ hwnd: 111, kind: 'wheel', x: 0, y: 0, delta: 120 })
      expect(asked[5]).toEqual({ hwnd: 111, kind: 'wheel', x: 0, y: 0, delta: -240, horizontal: true })
      expect(asked[6]).toEqual({ hwnd: 111, kind: 'wheel', x: 0, y: 0, delta: -240 })
      expect(asked[7]).toEqual({ hwnd: 111, key: 'Control', phase: 'down' })
      expect(asked[8]).toEqual({ hwnd: 111, key: 'a', phase: 'down', ctrl: true })
      expect(asked[9]).toEqual({ hwnd: 111, key: 'a', phase: 'up' })
      expect(asked[10]).toEqual({ hwnd: 111, key: 'LWin', phase: 'up' })
      expect(asked[11]).toEqual({ hwnd: 111, key: 'a', phase: 'down', ctrl: true, shift: true })
      expect(asked[12]).toEqual({ hwnd: 111, key: 'q', phase: 'up', alt: true })
      expect(asked[13]).toEqual({ hwnd: 111, key: 'r', phase: 'down', logo: true })
    })
  })
})

describe('the user\'s own operations', () => {
  it('takes the window forward and sends it back', async () => {
    await withDriver({}, async (driver, _log, requests) => {
      await driver.show(target())
      await driver.hide(target())
      expect(sent(requests).map(one => one.op)).toEqual(['show', 'hide'])
    })
  })

  it('answers alive while the program has windows', async () => {
    await withDriver({ byOp: { windows: [wins(win(111)), wins()] } }, async (driver) => {
      await expect(driver.alive(target())).resolves.toBe(true)
      await expect(driver.alive(target())).resolves.toBe(false)
      // A target without a process asks after process 0, and finds nothing.
      await expect(driver.alive({ id: 'win-1', width: 1, height: 1 })).resolves.toBe(false)
    })
  })

  it('closes the program when the user or the runner stops it', async () => {
    await withDriver({}, async (driver, _log, requests) => {
      await driver.stop(target())
      await driver.stop({ id: 'win-1', width: 1, height: 1 })
      expect(sent(requests)[0]).toEqual({ op: 'close', args: { pid: 4242 } })
      expect(sent(requests)[1]).toEqual({ op: 'close', args: { pid: 0 } })
    })
  })

  it('runs the self-test and reports one verdict per primitive', async () => {
    const verdicts = [{ op: 'launch', ok: true, note: 'the window appeared' }, { op: 'keys', ok: false, note: 'no editable element' }]
    await withDriver({ byOp: { selftest: [{ result: { verdicts } }] } }, async (driver) => {
      await expect(driver.selftest()).resolves.toEqual(verdicts)
    })
  })
})

describe('the ways the helper fails', () => {
  it('carries a refusal of the helper as its own failure', async () => {
    await withDriver({ byOp: { invoke: [{ error: 'The element takes no action.' }] } }, async (driver) => {
      await expect(driver.click(target(), { ref: 'uia-1' })).rejects.toThrow('The element takes no action.')
    })
  })

  it('fails everything still waiting when the helper exits, and keeps its last words', async () => {
    await withDriver({ byOp: { launch: [{ exit: 7, stderr: 'it broke' }] } }, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow(/The helper exited \(code 7\).*it broke/s)
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('The helper exited')
      await expect(driver.alive(target())).resolves.toBe(false)
    })
  })

  it('says so when the spawner itself could not run the helper', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('The helper died: spawn went wrong')
    }, {}, () => streamHandle({ done: Promise.reject(new Error('spawn went wrong')) }))
  })

  it('carries a stdin that cannot be written', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('Could not reach the helper')
    }, {}, () => {
      // Broken while the helper is starting, so the stream's own complaint is heard by the helper.
      const handle = streamHandle()
      ;(handle.stdin as Writable).destroy(new Error('pipe broken'))
      return handle
    })
  })

  it('gives up on an operation the helper never answers', async () => {
    await withDriver({ byOp: { read: [{ delayMs: 500, result: TREE }] } }, async (driver) => {
      await expect(driver.observe(target(), { maxElements: 10 })).rejects.toThrow('did not answer read within 200 ms')
    }, { opTimeoutMs: 200 })
  })

  it('ignores a write that failed after its request was given up on', async () => {
    // A stdin that holds every write's callback until the test releases it, and a driver with nothing to tell.
    const callbacks: ((error: Error | null) => void)[] = []
    const stdin = new Writable({ write(_chunk, _enc, callback) { callbacks.push(callback) } })
    await withDriver({}, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('did not answer launch within 200 ms')
      expect(callbacks).toHaveLength(1)
      // The late failure of the first write finds nobody waiting for it.
      callbacks[0]!(new Error('too late'))
    }, { opTimeoutMs: 200 }, () => streamHandle({ stdin }), ['log'])
  })

  it('notes a line it cannot read, and carries on', async () => {
    await withDriver({ byOp: { read: [{ raw: [' ', 'this is not json'], result: TREE }] } }, async (driver, log) => {
      const look = await driver.observe(target(), { maxElements: 10 })
      expect(look.elements).toHaveLength(3)
      expect(log.some(line => line.includes('could not be read'))).toBe(true)
    })
  })

  it('ignores an answer to a request that is no longer open', async () => {
    const stray = JSON.stringify({ id: 987654, ok: true, result: {}, focus: { changed: false, pid: 0, title: '', ours: true } })
    await withDriver({ byOp: { read: [{ raw: stray, result: TREE }] } }, async (driver, log) => {
      await driver.observe(target(), { maxElements: 10 })
      expect(log.some(line => line.includes('no longer open'))).toBe(true)
    })
  })

  it('tells when an operation moved the foreground of the user', async () => {
    const moved = { changed: true, pid: 999, title: 'Your window', ours: false }
    const own = { changed: true, pid: 4242, title: 'Notepad', ours: true }
    await withDriver({ byOp: { invoke: [{ result: {}, focus: moved }, { result: {}, focus: own }] } }, async (driver, log) => {
      await driver.click(target(), { ref: 'uia-1' })
      await driver.click(target(), { ref: 'uia-1' })
      expect(log.filter(line => line.includes('foreground window moved to "Your window"'))).toHaveLength(1)
    })
  })

  it('refuses to start when the helper cannot be compiled', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('The helper could not be compiled')
    }, { windir: '/nowhere-at-all' })
  })

  it('compiles from the machine\'s own places when the driver names none', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('The helper could not be compiled')
    }, {}, undefined, ['windir', 'source'])
  })

  it('refuses to spawn a helper without its pipes', async () => {
    await withDriver({}, async (driver) => {
      await expect(driver.start({ command: 'notepad.exe' })).rejects.toThrow('without the pipes it talks over')
    }, { source: 'a source of its own' }, () => streamHandle({ stdin: undefined, stdout: undefined }))
  })

  it('takes its programs down when it is disposed, twice if asked', async () => {
    const made = rig(START, {})
    const driver = made.driver
    await driver.start({ command: 'notepad.exe' })
    await driver.dispose()
    expect(sent(made.requests).map(one => one.op)).toContain('quit')
    await driver.dispose()
    await driver.dispose()
  })

  it('disposes through a helper that died first', async () => {
    const exits = { byOp: { launch: [{ result: { pid: 4242 } }, { exit: 5 }] }, fallback: { result: { windows: [win(111)] } } }
    await withDriver(exits, async (driver) => {
      await driver.start({ command: 'a.exe' })
      // The second start meets the exit; the dispose's close then finds a dead helper.
      await driver.start({ command: 'b.exe' }).catch(() => {})
      await driver.dispose()
    })
  })

  it('disposes cleanly when it never started', async () => {
    await withDriver({}, async (driver) => {
      await driver.dispose()
    })
  })
})

describe('the wiring of this platform', () => {
  it('offers the Windows table on Windows, and nothing here', () => {
    expect(windowsDrivers({ home: '/x', spawn: () => streamHandle() })).toEqual({})
  })
})
