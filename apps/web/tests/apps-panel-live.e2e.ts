/** The Apps panel's live path against a real program: the auto-open on the
 * model's first target, the chip strip, the live view's frames decoding
 * through the real gateway wire, the action log, and the panel's Stop. The
 * composition-mount check (apps-panel-mounts.e2e.ts) covers the empty state;
 * this one needs a machine that can actually run the private desktop, so it
 * skips beside it when the machine has no D-Bus daemon, no GTK development
 * files, or no compositor. */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { fixtureUserPrompts, launchWebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/fresh-round-trip/session.v3.jsonl', import.meta.url))
const WINDOW_C = fileURLToPath(new URL('../../../packages/computer-use/app-runner/tests/linux/fixtures/window.c', import.meta.url))

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version']).status === 0
const hasGtk = process.platform === 'linux' && spawnSync('pkg-config', ['--exists', 'gtk4']).status === 0
// A compositor present on PATH (not executed here: some machines refuse exec
// of its file-capability binary — that is what the driver's copy step is for).
const hasSway = process.platform === 'linux'
  && ['/usr/sbin/sway', '/usr/bin/sway', '/usr/local/bin/sway'].some(path => existsSync(path))

it('the Apps panel watches a real target and stops it', { skip: !hasDaemon || !hasGtk || !hasSway }, async () => {
  // The GTK window program, the driver suite's own fixture, compiled fresh.
  const buildDir = mkdtempSync(join(tmpdir(), 'dsh-panel-live-'))
  const flags = spawnSync('pkg-config', ['--cflags', '--libs', 'gtk4'], { encoding: 'utf8' })
  const windowExe = join(buildDir, 'window')
  const built = spawnSync('cc', [WINDOW_C, '-o', windowExe, ...flags.stdout.trim().split(/\s+/)], { encoding: 'utf8', timeout: 60_000 })
  expect(built.status, built.stderr).toBe(0)
  expect(existsSync(windowExe)).toBe(true)

  const scaffold = await launchWebScaffold({ replayFixture: FIXTURE, compareReplaySession: false })
  const browser = await chromium.launch()
  const page = await newEnglishPage(browser)
  const crashed: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error' && /slot entry crashed/.test(message.text())) crashed.push(message.text())
  })
  page.on('pageerror', (error) => { crashed.push(String(error)) })
  // The two host faces this test drives, narrowed locally: the lane's
  // excluded files typecheck without the host-plane Context merges, so the
  // full context type does not resolve here. The shapes are the contracts the
  // app-runner's own suites verify.
  interface HostFaces {
    readonly on: (event: 'session/created', handler: (created: { readonly id: string }) => void) => () => void
    readonly tools: {
      readonly get: (name: string) => {
        readonly execute: (args: { command: string; name: string }, execution: object) => Promise<unknown>
      } | undefined
    }
  }
  const host = scaffold.ctx as HostFaces
  // The session the browser is looking at, captured at its creation.
  const seen: string[] = []
  const offCreated = host.on('session/created', (created) => { seen[0] ??= created.id })
  try {
    await page.goto(scaffold.authenticatedUrl)
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const prompts = fixtureUserPrompts(readFileSync(FIXTURE, 'utf8'))
    const input = page.locator('[data-composer-input][contenteditable="true"]').first()
    await input.fill(prompts[0] ?? '')
    await input.press('Enter')
    await page.getByText('DONE', { exact: true }).waitFor({ timeout: 60_000 })
    expect(seen[0], 'the replay session exists').toBeTruthy()

    // Start a real program in the on-screen session, through the tool the
    // model would call, host-side: the panel's surface is the point here, not
    // the model's turn shape.
    const tool = host.tools.get('app_start')
    if (tool === undefined) throw new Error('app_start is not registered')
    const callId = 'panel-live-probe'
    await tool.execute({ command: windowExe, name: 'panelwindow' }, {
      callId, rootCallId: callId, name: 'app_start', arguments: { command: windowExe, name: 'panelwindow' },
      agent: { session: { id: seen[0] } }, signal: new AbortController().signal,
      token: Symbol('panel-live'), deferContext() {}, concludeTurn() {},
    })

    // The tab opens itself; the chip, the live view's real frames, the log.
    const pane = page.locator('[data-slot="sidebar.right.pane.tab"]')
    await pane.getByRole('tab', { name: 'panelwindow' }).waitFor({ timeout: 30_000 })
    const view = pane.getByRole('img')
    await view.waitFor({ timeout: 15_000 })
    // The frame bytes crossed the real gateway wire into a decodable image.
    await expect.poll(async () => await view.evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 15_000 })
      .toBeGreaterThan(0)
    await pane.getByText('What the model did').waitFor({ timeout: 5_000 })

    // The user's Stop closes the target; the empty state comes back.
    await pane.getByRole('button', { name: 'Stop' }).click()
    await pane.getByText('Nothing is running').waitFor({ timeout: 30_000 })
    expect(crashed, 'the browser console must stay clean').toEqual([])
  } finally {
    offCreated()
    await browser.close()
    await scaffold.close().catch(() => {})
    rmSync(buildDir, { recursive: true, force: true })
  }
}, 300_000)
