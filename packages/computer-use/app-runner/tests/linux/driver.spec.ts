/**
 * The Linux driver end to end, against the archive's own compositor runtime
 * (named by `DSLRH_TEST_RUNTIME`) or one built from the machine's, the
 * machine's buses, and a small GTK program: start, read, click, type, press a
 * key, capture, panel input, and the teardown. Skipped where the machine has
 * no D-Bus daemon, no GTK development files, or no compositor to run.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { spawn as nodeSpawn } from 'node:child_process'
import { LinuxDesktopDriver } from '../../src/linux/index.ts'
import { compositorExecutable } from '../../src/linux/desktop.ts'
import { Accessibility } from '../../src/linux/atspi.ts'
import { DBusError } from '../../src/linux/dbus.ts'

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version']).status === 0
const hasGtk = process.platform === 'linux' && spawnSync('pkg-config', ['--exists', 'gtk4']).status === 0
const hasGlib = process.platform === 'linux' && spawnSync('pkg-config', ['--exists', 'glib-2.0']).status === 0
// The archive's runtime, as an extracted tree lays it out. A stock desktop has
// no compositor; the archive bundles one, so the suite runs against that.
const givenRuntime = process.env.DSLRH_TEST_RUNTIME
const bundledRuntime = givenRuntime !== undefined
  && existsSync(join(givenRuntime, 'bin', 'sway'))
  && existsSync(join(givenRuntime, 'bin', 'grim'))
  ? givenRuntime
  : undefined
// The machine's compositor, wherever it hides; its executable is only looked for.
const systemSway = ['/usr/sbin/sway', '/usr/bin/sway', '/usr/local/bin/sway'].find(path => existsSync(path))
const hasSway = process.platform === 'linux'
  && (bundledRuntime !== undefined || (systemSway !== undefined && spawnSync('grim', ['--help']).status !== null))

const fixtures = join(import.meta.dirname, 'fixtures')
const windowC = join(fixtures, 'window.c')

describe('the installed compositor capability-free executable', () => {
  it('copies a binary that is on PATH and hands the copy path back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-comp-'))
    try {
      const copy = compositorExecutable('node', dir)
      expect(copy).toBe(join(dir, 'node'))
      expect(existsSync(copy)).toBe(true)
      expect(copy).not.toBe(process.execPath)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('hands an unresolvable name back unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-comp-'))
    try {
      expect(compositorExecutable('no-such-compositor-anywhere', dir)).toBe('no-such-compositor-anywhere')
      expect(existsSync(join(dir, 'no-such-compositor-anywhere'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** Compiles the GTK fixture once for the whole suite. */
function buildFixture(dir: string): string | undefined {
  const flags = spawnSync('pkg-config', ['--cflags', '--libs', 'gtk4'], { encoding: 'utf8' })
  if (flags.status !== 0) return undefined
  const out = join(dir, 'window')
  const built = spawnSync('cc', [windowC, '-o', out, ...flags.stdout.trim().split(/\s+/)], { encoding: 'utf8', timeout: 60_000 })
  return built.status === 0 && existsSync(out) ? out : undefined
}

describe.skipIf(!hasDaemon || !hasGtk || !hasSway || !hasGlib)('the Linux driver on the machine', () => {
  const homes: string[] = []
  const runtimes: string[] = []
  const children: SubprocessHandle[] = []
  // One runtime for the whole suite; the compositor runs from a plain copy.
  const runtime = testRuntime()
  let fixture: string | undefined
  let fixtureDir: string | undefined

  afterEach(async () => {
    for (const child of children.splice(0)) child.terminate()
    if (fixtureDir !== undefined) {
      rmSync(fixtureDir, { recursive: true, force: true })
      fixtureDir = undefined
    }
    fixture = undefined
  })

  afterAll(() => {
    for (const root of runtimes.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  /**
   * A runtime shaped like the archive's: the one the environment names, or the
   * machine's compositor copied so its packaged capability does not stop the
   * exec, with the machine's keyboard data and screenshot program beside it.
   */
  function testRuntime(): string | undefined {
    if (bundledRuntime !== undefined) return bundledRuntime
    if (systemSway === undefined || !existsSync('/usr/bin/grim')) return undefined
    const root = mkdtempSync(join(tmpdir(), 'dsh-runtime-'))
    runtimes.push(root)
    mkdirSync(join(root, 'bin'), { recursive: true })
    mkdirSync(join(root, 'share', 'xkb-data'), { recursive: true })
    const copied = join(root, 'bin', 'sway')
    rmSync(copied, { force: true })
    spawnSync('cp', [systemSway, copied])
    spawnSync('cp', ['/usr/bin/grim', join(root, 'bin', 'grim')])
    symlinkSync('/usr/share/X11/xkb', join(root, 'share', 'xkb-data', 'xkb'))
    return root
  }

  /** The driver options over one home, with every child recorded for the cleanup. */
  function driverOptions(runtime: string): import('../../src/linux/index.ts').LinuxDriverOptions {
    const home = mkdtempSync(join(tmpdir(), 'dsh-driver-'))
    homes.push(home)
    return {
      home,
      size: { width: 1024, height: 640 },
      runtime,
      spawn: (spec: SubprocessSpawnSpec): SubprocessHandle => {
        const spawned = nodeSpawn(spec.argv[0] ?? '', spec.argv.slice(1), {
          cwd: spec.cwd === undefined ? tmpdir() : spec.cwd,
          env: { ...process.env, ...spec.env },
          // The desktop reads the bus daemons' addresses from stdout.
          stdio: ['ignore', 'pipe', 'ignore'],
          detached: true,
        })
        spawned.unref()
        let out = ''
        spawned.stdout?.on('data', (chunk) => { out += String(chunk) })
        const handle: SubprocessHandle = {
          pid: spawned.pid,
          stdin: undefined,
          stdout: undefined,
          stderr: undefined,
          control: undefined,
          collected: {
            stdout: {
              readFrom: (from: number) => ({ text: out.slice(from), nextOffset: Math.max(from, out.length), lossy: false }),
            },
          },
          terminate: () => {
            try {
              if (spawned.pid !== undefined) process.kill(-spawned.pid, 'SIGTERM')
            } catch {
              try { spawned.kill() } catch { /* gone */ }
            }
          },
          waitForExit: async () => true,
          done: new Promise((resolve) => {
            spawned.once('exit', (code, signal) => { resolve({ exitCode: code, signal }) })
          }),
        }
        children.push(handle)
        return handle
      },
    }
  }

  it('runs a program, reads it, acts on it, and captures its window', { timeout: 60_000 }, async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-fixture-'))
    fixture = buildFixture(fixtureDir)
    expect(fixture, 'the GTK fixture must compile on this machine').toBeTruthy()
    if (runtime === undefined) return
    const driver = new LinuxDesktopDriver(driverOptions(runtime))
    try {
      const target = await driver.start({ command: fixture as string, cwd: fixtureDir })
      expect(target.pid).toBeGreaterThan(0)
      expect(target.width).toBeGreaterThan(0)
      // The tree: a window with an entry, a button and a label. A program that
      // has just started registers its tree as it goes, so the look polls.
      let look = await driver.observe(target, { maxElements: 400 })
      await vi.waitFor(async () => {
        look = await driver.observe(target, { maxElements: 400 })
        expect(look.elements.map(element => element.role)).toContain('button')
      }, 8_000)
      expect(look.title).toBe('Spike GTK4')
      const roles = look.elements.map(element => element.role)
      // GTK4 names its roles in the toolkit's own words.
      expect(roles).toContain('text box')
      expect(roles).toContain('label')
      const entry = look.elements.find(element => element.role === 'text box')
      expect(entry?.editable).toBe(true)
      // Type through the keyboard layer.
      await driver.type(target, 'hello from the driver', undefined)
      const after = await driver.observe(target, { maxElements: 400 })
      const entryAfter = after.elements.find(element => element.role === 'text box')
      expect(entryAfter?.value).toBe('hello from the driver')
      // Click the button through its own action.
      const button = after.elements.find(element => element.role === 'button')
      expect(button?.clickable).toBe(true)
      expect(button?.ref).toBeTruthy()
      await driver.click(target, { ref: button!.ref })
      // The status label (not the button's own "Apply" label) carries the answer.
      await vi.waitFor(async () => {
        const clicked = await driver.observe(target, { maxElements: 400 })
        expect(clicked.elements.map(element => element.value)).toContain('Clicked!')
      }, 5_000)
      // Replace the entry's text directly, then press a shortcut through the keyboard layer.
      expect(entryAfter?.ref).toBeTruthy()
      await driver.type(target, 'replaced', entryAfter!.ref)
      await driver.key(target, 'ctrl+a')
      const replaced = await driver.observe(target, { maxElements: 400 })
      expect(replaced.elements.find(element => element.role === 'text box')?.value).toBe('replaced')
      // Characters off the US layout go through spare keys, as does a bare one.
      await driver.type(target, ' é', undefined)
      await driver.key(target, 'ü')
      const accented = await driver.observe(target, { maxElements: 400 })
      const accentedText = accented.elements.find(element => element.role === 'text box')?.value ?? ''
      expect(accentedText).toContain('é')
      expect(accentedText).toContain('ü')
      // A click in the window by coordinates, and a roll of the wheel over the
      // scroll view: the fixture mirrors its adjustment value into a label.
      await driver.click(target, { x: (entryAfter?.box?.x ?? 20) + 5, y: (entryAfter?.box?.y ?? 20) + 5 })
      const scrollValue = async (): Promise<number> => {
        const snapshot = await driver.observe(target, { maxElements: 400 })
        const text = snapshot.elements.map(element => element.value ?? '').find(value => /^scroll \d+$/.test(value)) ?? ''
        return Number(text.slice('scroll '.length)) || 0
      }
      await vi.waitFor(async () => { expect(await scrollValue()).toBe(0) }, 5_000)
      await driver.click(target, { scroll: 'down' })
      await vi.waitFor(async () => { expect(await scrollValue()).toBeGreaterThan(0) }, 5_000)
      const scrolledDown = await scrollValue()
      await driver.click(target, { scroll: 'up' })
      await vi.waitFor(async () => { expect(await scrollValue()).toBeLessThan(scrolledDown) }, 5_000)
      // The horizontal wheel has nothing to roll here and must not fail.
      await driver.click(target, { scroll: 'left' })
      await driver.click(target, { scroll: 'right' })
      // A look that stays within one element, and one whose element has since gone.
      expect(entryAfter?.ref).toBeTruthy()
      const within = await driver.observe(target, { maxElements: 400, within: entryAfter!.ref })
      expect(within.elements.length).toBeGreaterThan(0)
      const gone = await driver.observe(target, { maxElements: 400, within: 'no-such-element' })
      expect(gone.elements.length).toBeGreaterThan(0)
      // The panel's input: the pointer moves, the wheel rolls over the scroll
      // view (the panel sends the position it was rolled over), and a select-all
      // through held modifiers replaces the entry's content with one key.
      await driver.input(target, { type: 'pointerMove', x: 30, y: 30 })
      const beforePanelWheel = await scrollValue()
      await driver.input(target, {
        type: 'wheel',
        x: Math.round(target.width / 2),
        y: Math.round(target.height * 0.7),
        deltaX: 0,
        deltaY: 120,
      })
      await vi.waitFor(async () => { expect(await scrollValue()).toBeGreaterThan(beforePanelWheel) }, 5_000)
      await driver.input(target, { type: 'pointerDown', x: 30, y: 30, button: 'left' })
      await driver.input(target, { type: 'pointerUp', x: 30, y: 30, button: 'left' })
      await driver.input(target, { type: 'keyDown', key: 'ctrl' })
      // A held modifier needs a beat before the key lands, the way a real hand types.
      await new Promise((resolve) => { setTimeout(resolve, 40) })
      await driver.input(target, { type: 'keyDown', key: 'a' })
      await driver.input(target, { type: 'keyUp', key: 'a' })
      await driver.input(target, { type: 'keyUp', key: 'ctrl' })
      await driver.input(target, { type: 'keyDown', key: 'b' })
      await driver.input(target, { type: 'keyUp', key: 'b' })
      const afterInput = await driver.observe(target, { maxElements: 400 })
      // ctrl+a selected everything and 'b' replaced it, wherever the caret was.
      expect(afterInput.elements.find(element => element.role === 'text box')?.value ?? '').toBe('b')
      // A click without anything to click is refused, and a held character is not a key.
      await expect(driver.click(target, {})).rejects.toThrow('A click needs')
      await expect(driver.input(target, { type: 'keyDown', key: 'é' })).rejects.toThrow('cannot hold')
      // A page cannot be opened by a program driver, and neither can a commandless start.
      await expect(driver.start({ url: 'file:///tmp/x' })).rejects.toThrow('not available')
      await expect(driver.start({})).rejects.toThrow('A program needs a command')
      // The picture: the window's own pixels.
      const frame = await driver.frame(target)
      expect(frame.data.length).toBeGreaterThan(100)
      expect(frame.width).toBeGreaterThan(0)
      // The program is alive, and its window carries the title.
      await expect(driver.alive(target)).resolves.toBe(true)
      // The hidden desktop cannot be brought forward.
      await expect(driver.show()).rejects.toThrow('hidden desktop')
    } finally {
      await driver.dispose()
    }
  })

  it('reads a program that publishes no tree as an empty one', { timeout: 60_000 }, async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-fixture-'))
    fixture = buildFixture(fixtureDir)
    if (runtime === undefined) return
    // A program the registry has nothing for: a window, but no tree.
    // The registry answers every application lookup with nothing, so the
    // program has a window but no tree.
    class TreelessDriver extends LinuxDesktopDriver {
      protected override async a11y(): Promise<Accessibility> {
        // The registry's root answers an empty child list: the program registered nothing.
        return new Accessibility((_destination, path, _iface, member) => {
          const registryRoot = path === '/org/a11y/atspi/accessible/root'
          if (member === 'GetChildren' && registryRoot) return Promise.resolve([[]])
          return Promise.reject(new DBusError('org.a11y.atspi.Error.NoSuchAccessible', 'gone'))
        })
      }
    }
    const driver = new TreelessDriver(driverOptions(runtime))
    try {
      const target = await driver.start({ command: fixture as string })
      const look = await driver.observe(target, { maxElements: 400 })
      expect(look.elements).toEqual([])
      expect(look.title).toBe('Spike GTK4')
      // A picture is still asked for and taken.
      expect((await driver.observe(target, { maxElements: 400, screenshot: true })).image?.data.length).toBeGreaterThan(100)
    } finally {
      await driver.dispose()
    }
  })

  it('reports a program that never shows a window', { timeout: 30_000 }, async () => {
    if (runtime === undefined) return
    const driver = new LinuxDesktopDriver({ ...driverOptions(runtime), windowTimeoutMs: 1_500 })
    try {
      await expect(driver.start({ command: 'sleep', args: ['30'] })).rejects.toThrow(
        /showed no window.*launcher or wrapper.*real GUI executable.*app_start \{ url \}/s,
      )
    } finally {
      await driver.dispose()
    }
  })

  it('finds and drives the GUI a launcher spawns, and stops the process tree', { timeout: 60_000 }, async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-fixture-'))
    fixture = buildFixture(fixtureDir)
    if (runtime === undefined) return
    const launcher = join(fixtureDir, 'launcher.sh')
    writeFileSync(launcher, `#!/bin/sh\n"${fixture as string}" &\nexit 0\n`, { mode: 0o755 })
    const driver = new LinuxDesktopDriver(driverOptions(runtime))
    try {
      const target = await driver.start({ command: launcher })
      await vi.waitFor(async () => {
        const look = await driver.observe(target, { maxElements: 400 })
        expect(look.elements.map(element => element.role)).toContain('button')
      }, 8_000)
      await driver.stop(target)
      await vi.waitFor(async () => { await expect(driver.alive(target)).resolves.toBe(false) }, 5_000)
    } finally {
      await driver.dispose()
    }
  })

  it('closes the program when it stops the target', { timeout: 60_000 }, async () => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-fixture-'))
    fixture = buildFixture(fixtureDir)
    if (runtime === undefined) return
    const driver = new LinuxDesktopDriver(driverOptions(runtime))
    try {
      const target = await driver.start({ command: fixture as string })
      await driver.stop(target)
      // The window closes within moments of the signal.
      await vi.waitFor(async () => { await expect(driver.alive(target)).resolves.toBe(false) }, 5_000)
    } finally {
      await driver.dispose()
    }
  })
})
