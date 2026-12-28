/** fork(apps): the plugin mount — which models get the tools, the screenshot
 * parameter per model, the remote the panel calls, and the cleanup. */
import { requestToolShapers } from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { Context } from '@deepseek-ai/cordis'
import type { ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import type { ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '../src/config.ts'
import type { Driver, DriverTable } from '../src/driver.ts'
import { AppError } from '../src/error.ts'
import { APPS_CHANGED } from '../src/events.ts'
import { apply, inject, name } from '../src/index.ts'
import { forPanel } from '../src/service.ts'
import { apply as applyTools, inject as injectTools, name as toolsName } from '../src/tools-plugin.ts'
import { fakeDriver, image, type FakeDriver, type FakeDriverOptions } from './fake-driver.ts'

const contexts: Context[] = []
const homes: string[] = []
let savedHome: string | undefined
beforeEach(() => {
  // The mount writes the browser-port request beside the harness home; the
  // tests keep that inside their own temporary home.
  savedHome = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-apply-'))
  homes.push(home)
  process.env.DSH_HOME = home
})
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** Volatile getters over fixed values, in the shape the loader produces. */
function configWith(values: Partial<{ enabled: boolean; models: string[]; browser: 'bundled' | 'off' }> = {}): Config {
  return {
    enabled: { get: () => values.enabled ?? true },
    models: { get: () => values.models ?? [] },
    maxElements: { get: () => 400 },
    screen: { get: () => '1280x800' },
    compositor: { get: () => 'bundled' as const },
    compositorPath: { get: () => '' },
    gpuDevice: { get: () => '' },
    browser: { get: () => values.browser ?? 'bundled' },
  }
}

/** The reference the fake attachment store hands back for every screenshot. */
const REF: ImageAttachmentRef = {
  attachmentId: AttachmentId('b'.repeat(64)), mediaType: 'image/png', bytes: 4, width: 320, height: 200,
}

const TOOLS = ['app_start', 'app_look', 'app_click', 'app_type', 'app_key', 'app_go', 'app_stop']
const FIRST = 'app "notepad" — window "notepad"\n[1] button "OK"\n[2] text'
const NOTE = 'No screenshot is included: this model cannot view images.'

interface World {
  readonly ctx: Context
  /** An agent of this world, created with the model named, or without one when `undefined`. */
  readonly agent: (model: string | undefined) => Promise<Agent>
  /** The drivers created, in order. */
  readonly drivers: FakeDriver[]
  /** The plugin's own scope, to take the plugin down alone. */
  readonly fork: { dispose(): Promise<void> }
  /** Models that cannot view images. */
  readonly blind: Set<string>
  /** Models whose lookup fails. */
  readonly broken: Set<string>
  /** Models whose lookup says nothing about images. */
  readonly silent: Set<string>
  /** The bytes of every screenshot the store kept. */
  readonly saved: Uint8Array[]
  /** Makes the store lose what it is given. */
  lose: boolean
  /** Runs while the store is saving, as a cancellation during the save would. */
  whileSaving: () => void
}

/**
 * The plugin mounted over its services. Without kinds of target it mounts
 * none, and the tools answer that programs cannot run here.
 */
async function world(config = configWith(), kinds: readonly ('app' | 'page')[] = [], options: FakeDriverOptions & { attachments?: boolean } = {}): Promise<World> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  // The desktops' spawner stands in; the driver behind it has its own suites.
  ctx.provide('subprocess', { spawn: () => { throw new Error('no subprocess in this rig') } } as never)
  const drivers: FakeDriver[] = []
  const factory = (kind: 'app' | 'page') => async (): Promise<Driver> => {
    const driver = fakeDriver({ ...options, kind })
    drivers.push(driver)
    return driver
  }
  const table: DriverTable = {
    ...(kinds.includes('app') ? { app: factory('app') } : {}),
    ...(kinds.includes('page') ? { page: factory('page') } : {}),
  }
  const blind = new Set<string>()
  const broken = new Set<string>()
  const silent = new Set<string>()
  vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(async (_provider, model) => {
    if (broken.has(model)) throw new Error(`no such model: ${model}`)
    return (silent.has(model) ? {} : { inputModalities: blind.has(model) ? ['text'] : ['text', 'image'] }) as never
  })
  vi.spyOn(ctx.llm, 'imageRequestTarget').mockReturnValue({ width: 1000, height: 1000, maxImageBytes: 1, imageTargetBytes: 1 })
  const saved: Uint8Array[] = []
  const state = { lose: false, whileSaving: () => {} }
  if (options.attachments !== false) {
    ctx.provide('attachments', {
      saveImages: async (shots: readonly { data: Uint8Array }[]) => {
        state.whileSaving()
        if (state.lose) return []
        return shots.map((shot) => {
          saved.push(shot.data)
          return REF
        })
      },
      readImageRequest: async () => ({ data: new Uint8Array(), mediaType: 'image/png', bytes: 4, width: REF.width, height: REF.height }),
    } as never)
  }
  // Mounted as the loader mounts the host and preset-scoped halves.
  const hostFork = ctx.plugin({
    name, inject,
    apply: (scope: Context) => { apply(scope, config, table) },
  })
  await hostFork
  const toolsFork = ctx.plugin({
    name: toolsName, inject: injectTools,
    apply: applyTools,
  })
  await toolsFork
  const fork = {
    dispose: async () => {
      await toolsFork.dispose()
      await hostFork.dispose()
    },
  }
  return {
    ctx,
    fork,
    drivers,
    blind,
    broken,
    silent,
    saved,
    agent: async (model) => {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId(`session-${model ?? 'bare'}`),
        ...(model === undefined ? {} : { agentOptions: { provider: 'test', model } }),
      })
      return agent
    },
    get lose(): boolean { return state.lose },
    set lose(value: boolean) { state.lose = value },
    get whileSaving(): () => void { return state.whileSaving },
    set whileSaving(run: () => void) { state.whileSaving = run },
  }
}

/** The tools one model is offered in a step. */
async function offered(w: World, agent: Agent): Promise<string[]> {
  const toolSet = await w.ctx.tools.resolve({
    agent, modelSelection: { provider: 'test', model: agent.options.model ?? 'none' }, signal: new AbortController().signal,
  })
  try {
    return w.ctx.tools.schemas(agent, toolSet).map(tool => tool.name)
  } finally {
    toolSet.dispose()
  }
}

/** The assembled system prompt one model gets in a step. */
async function promptFor(w: World, agent: Agent): Promise<string> {
  const modelSelection = { provider: 'test', model: agent.options.model ?? 'none' }
  const toolSet = await w.ctx.tools.resolve({ agent, modelSelection, signal: new AbortController().signal })
  try {
    return renderPrompt(await w.ctx.systemPrompt.assemble({ scope: agent, agent, modelSelection, toolSet }))
  } finally {
    toolSet.dispose()
  }
}

/** The parameter names of each registered tool, after the request shaper ran for a model. */
function shaped(w: World, model: string): Record<string, string[]> {
  const shaper = requestToolShapers()[0]
  if (shaper === undefined) throw new Error('the plugin registered no request shaper')
  return Object.fromEntries(shaper.tools(w.ctx.tools.schemas(), { provider: 'test', model }).map((tool: ToolSchema) => {
    const { properties } = tool.parameters as { properties?: Record<string, unknown> }
    return [tool.name, properties === undefined ? [] : Object.keys(properties)]
  }))
}

/** What the model receives from one call of a registered tool. */
async function run(w: World, agent: Agent, name: string, args: JsonValue, signal = new AbortController().signal): Promise<ContentBlock[]> {
  const tool = w.ctx.tools.get(name)
  if (tool === undefined) throw new Error(`${name} is not registered`)
  const callId = ToolCallId('call-1')
  const exec: ToolRunContext = {
    callId, rootCallId: callId, name, arguments: args, agent, signal,
    token: Symbol('execution') as ToolExecutionToken, deferContext() {}, concludeTurn() {},
  }
  return tool.output.render(args, await tool.execute(args, exec) as JsonValue)
}

/** Gives the first window of the first driver a screenshot to take. */
function withScreenshot(w: World, driver = 0): void {
  w.drivers[driver]!.windows.get('t1')!.image = image()
}

describe('which models get the tools', () => {
  it('asks the launcher for a browser port when pages are on, and not when off', async () => {
    const marker = () => join(process.env.DSH_HOME ?? '', 'app-runner', 'browser-port.requested')
    const mounted = await world()
    expect(existsSync(marker())).toBe(true)
    await mounted.ctx.fiber.dispose()
    unlinkSync(marker())
    const off = await world(configWith({ browser: 'off' }))
    expect(existsSync(marker())).toBe(false)
    await off.ctx.fiber.dispose()
  })

  it('offers all seven to every model, and none while disabled', async () => {
    const on = await world()
    expect(await offered(on, await on.agent('any-model'))).toEqual(TOOLS)
    const off = await world(configWith({ enabled: false }))
    expect(await offered(off, await off.agent('any-model'))).toEqual([])
  })

  it('offers them only to the models named', async () => {
    const w = await world(configWith({ models: ['smart', 'big'] }))
    expect(await offered(w, await w.agent('smart'))).toEqual(TOOLS)
    expect(await offered(w, await w.agent('other'))).toEqual([])
  })

  it('withdraws them with the plugin', async () => {
    const w = await world()
    await w.agent('any-model')
    expect(w.ctx.tools.get('app_start')).toBeDefined()
    expect(requestToolShapers()).toHaveLength(1)
    await w.fork.dispose()
    expect(w.ctx.tools.get('app_start')).toBeUndefined()
    expect(requestToolShapers()).toHaveLength(0)
    expect(w.ctx.get('appRunner')).toBeUndefined()
  })
})

describe('the screenshot parameter', () => {
  it('is offered only to models that view images', async () => {
    const w = await world()
    w.blind.add('text-only')
    // A model nothing is known about gets the smaller schema.
    expect(shaped(w, 'text-only').app_look).not.toContain('screenshot')
    await offered(w, await w.agent('text-only'))
    expect(shaped(w, 'text-only').app_look).toEqual(['app', 'element'])
    await offered(w, await w.agent('seeing'))
    expect(shaped(w, 'seeing').app_look).toContain('screenshot')
    expect(shaped(w, 'seeing').app_start).toEqual(['command', 'args', 'cwd', 'url', 'name'])
    // A model whose entry says nothing about images is treated as one that cannot view them.
    w.silent.add('unlisted')
    await offered(w, await w.agent('unlisted'))
    expect(shaped(w, 'unlisted').app_look).not.toContain('screenshot')
  })

  it('leaves a tool without parameters alone', async () => {
    await world()
    const bare: ToolSchema = { name: 'clock', description: 'd', parameters: { type: 'object' } }
    expect(requestToolShapers()[0]!.tools([bare], { provider: 'test', model: 'text-only' })).toEqual([bare])
    // An `app_look` that was already stripped keeps no empty `screenshot` slot behind.
    const stripped: ToolSchema = { name: 'app_look', description: 'd', parameters: { type: 'object' } }
    expect(requestToolShapers()[0]!.tools([stripped], { provider: 'test', model: 'text-only' })).toEqual([
      { ...stripped, parameters: { type: 'object', properties: {} } },
    ])
  })

  it('is left out while the model cannot be looked up, and offered once it can', async () => {
    const w = await world()
    w.broken.add('ghost')
    const ghost = await w.agent('ghost')
    expect(await offered(w, ghost)).toEqual(TOOLS)
    expect(shaped(w, 'ghost').app_look).not.toContain('screenshot')
    w.broken.delete('ghost')
    await offered(w, ghost)
    expect(shaped(w, 'ghost').app_look).toContain('screenshot')
  })

  it('survives another preset tool half that never activated for the model', async () => {
    const w = await world()
    const seeing = await w.agent('seeing')
    await offered(w, seeing)
    // Every shipped preset mounts its own tools half eagerly; only the active
    // preset's activation warms a per-model capability lookup. The shapers are
    // host-wide, so an inactive half must see the capability the active half
    // resolved instead of stripping screenshot for every request.
    const other = createScope(w.ctx, { name: 'other-preset' })
    const otherTools = other.ctx.plugin({
      name: toolsName, inject: injectTools,
      apply: applyTools,
    })
    await otherTools
    const schemas = requestToolShapers().reduce<ToolSchema[]>(
      (tools, shaper) => shaper.tools(tools, { provider: 'test', model: 'seeing' }),
      w.ctx.tools.schemas(),
    )
    const look = schemas.find(tool => tool.name === 'app_look')
    expect(look?.parameters).toMatchObject({ properties: { screenshot: { type: 'boolean' } } })
    w.blind.add('text-only')
    const blind = await w.agent('text-only')
    await offered(w, blind)
    const blindSchemas = requestToolShapers().reduce<ToolSchema[]>(
      (tools, shaper) => shaper.tools(tools, { provider: 'test', model: 'text-only' }),
      w.ctx.tools.schemas(),
    )
    const blindLook = blindSchemas.find(tool => tool.name === 'app_look')
    const blindProperties = (blindLook?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
    expect(Object.keys(blindProperties)).not.toContain('screenshot')
  })
})

describe('the model-facing app guidance', () => {
  it('sits in the prompt only while the app tools are offered, and says how to use apps and pages', async () => {
    const w = await world()
    const seeing = await w.agent('seeing')
    const prompt = await promptFor(w, seeing)
    expect(prompt).toContain('Use the app tools')
    expect(prompt).toContain('app_start { url }')
    expect(prompt).toContain('background browser tab')
    expect(prompt).toContain('do not launch a browser executable')
    expect(prompt).toContain('without taking focus')
    expect(prompt).toContain('screenshot: true')

    const off = await world(configWith({ enabled: false }))
    expect(await promptFor(off, await off.agent('seeing'))).not.toContain('Use the app tools')
    const filtered = await world(configWith({ models: ['smart'] }))
    expect(await promptFor(filtered, await filtered.agent('other'))).not.toContain('Use the app tools')
    await w.fork.dispose()
    expect(await promptFor(w, seeing)).not.toContain('Use the app tools')
  })

  it('tells a model that cannot view images the text path and to stop on an empty tree', async () => {
    const w = await world()
    w.blind.add('text-only')
    const prompt = await promptFor(w, await w.agent('text-only'))
    expect(prompt).toContain('Use the app tools')
    expect(prompt).toContain('cannot view screenshots')
    expect(prompt).toContain('no accessible elements')
    expect(prompt).toContain('report that')
    expect(prompt).not.toContain('screenshot: true')
  })
})

describe('screenshots', () => {
  it('say an empty tree cannot be inspected when the model cannot view images, and point a seeing model at a screenshot', async () => {
    const w = await world(configWith(), ['app'])
    w.blind.add('text-only')
    const blind = await w.agent('text-only')
    await run(w, blind, 'app_start', { command: 'notepad' })
    w.drivers[0]!.windows.get('t1')!.elements = []
    expect(await run(w, blind, 'app_look', { app: 'notepad' })).toEqual([{
      type: 'text',
      text: 'app "notepad" — window "notepad"\nIt shows nothing that can be described as elements.\n'
        + 'No accessible elements were reported. This model cannot view screenshots, so the target cannot be inspected through its accessible controls; report that instead of retrying.',
    }])
    const seeing = await w.agent('seeing')
    await run(w, seeing, 'app_start', { command: 'calc' })
    w.drivers[1]!.windows.get('t1')!.elements = []
    expect(await run(w, seeing, 'app_look', { app: 'calc' })).toEqual([{
      type: 'text',
      text: 'app "calc" — window "calc"\nIt shows nothing that can be described as elements.\n'
        + 'No accessible elements were reported; call app_look with screenshot: true to see the window.',
    }])
  })

  it('are stored for a model that views images, in the size the store reads them back', async () => {
    const w = await world(configWith(), ['app'])
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    withScreenshot(w)
    expect(await run(w, agent, 'app_look', { app: 'notepad', screenshot: true })).toEqual([
      { type: 'text', text: `${FIRST}\nScreenshot: 320x200 pixels.` },
      { type: 'image', attachment: REF },
    ])
    expect(w.saved.map(bytes => [...bytes])).toEqual([[137, 80, 78, 71]])
  })

  it('follow the model the session is routed to, not the one it was created with', async () => {
    const w = await world(configWith(), ['app'])
    w.blind.add('blind-route')
    const agent = await w.agent('seeing')
    agent.session.append('request/header', { header: { config: { provider: 'test', model: 'blind-route' } }, reason: 'initial' })
    await run(w, agent, 'app_start', { command: 'notepad' })
    withScreenshot(w)
    expect(await run(w, agent, 'app_look', { app: 'notepad', screenshot: true })).toEqual([{ type: 'text', text: `${FIRST}\n${NOTE}` }])
    expect(w.saved).toEqual([])
  })

  it('are left out for a model that cannot view images, a session without a model, or a host without a store', async () => {
    const w = await world(configWith(), ['app'])
    w.blind.add('text-only')
    const blind = await w.agent('text-only')
    await run(w, blind, 'app_start', { command: 'notepad' })
    withScreenshot(w)
    expect(await run(w, blind, 'app_look', { app: 'notepad', screenshot: true })).toEqual([{ type: 'text', text: `${FIRST}\n${NOTE}` }])
    const bare = await w.agent(undefined)
    await run(w, bare, 'app_start', { command: 'notepad' })
    withScreenshot(w, 1)
    expect(await run(w, bare, 'app_look', { app: 'notepad', screenshot: true })).toEqual([{ type: 'text', text: `${FIRST}\n${NOTE}` }])
    const storeless = await world(configWith(), ['app'], { attachments: false })
    const agent = await storeless.agent('seeing')
    await run(storeless, agent, 'app_start', { command: 'notepad' })
    withScreenshot(storeless)
    expect(await run(storeless, agent, 'app_look', { app: 'notepad', screenshot: true })).toEqual([{ type: 'text', text: `${FIRST}\n${NOTE}` }])
    expect(w.saved).toEqual([])
    expect(storeless.saved).toEqual([])
  })

  it('fail the call when the store loses the screenshot, or the call is cancelled', async () => {
    const w = await world(configWith(), ['app'])
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    withScreenshot(w)
    w.lose = true
    await expect(run(w, agent, 'app_look', { app: 'notepad', screenshot: true })).rejects.toThrow('The attachment store returned no reference for the screenshot.')
    w.lose = false
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(run(w, agent, 'app_look', { app: 'notepad', screenshot: true }, cancelled.signal)).rejects.toThrow()
    const during = new AbortController()
    w.whileSaving = () => { during.abort() }
    await expect(run(w, agent, 'app_look', { app: 'notepad', screenshot: true }, during.signal)).rejects.toThrow()
  })
})

describe('the appRunner remote', () => {
  it('turns a refusal into a remote error with its code, and passes anything else on', () => {
    const refusal = forPanel(new AppError('gone', 'The app closed.'))
    expect(refusal).toBeInstanceOf(RemoteError)
    expect(refusal).toMatchObject({ code: 'appRunner/gone', message: 'The app closed.', details: {} })
    const bug = new TypeError('not a refusal')
    expect(forPanel(bug)).toBe(bug)
  })

  it('says what cannot run where no driver is given', async () => {
    const w = await world()
    expect(await w.ctx.appRunner.status({ sessionId: 's' })).toEqual({
      targets: [], log: [],
      unavailable: 'Running programs is not available on this system. Opening web pages is not available: the browser cannot be driven.',
    })
    expect(await run(w, await w.agent('seeing'), 'app_start', { command: 'notepad' })).toEqual([
      { type: 'text', text: 'Running programs is not available on this system.' },
    ])
  })

  it('serves the panel: status, a frame, hide, forwarded input, and stop', async () => {
    const w = await world(configWith(), ['app', 'page'])
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    await run(w, agent, 'app_start', { command: 'calc' })
    await run(w, agent, 'app_start', { url: 'https://example.com' })
    const session = { sessionId: 'session-seeing' }
    const target = { ...session, app: 'calc' }
    const status = await w.ctx.appRunner.status(session)
    expect(status.targets.map(entry => entry.name)).toEqual(['notepad', 'calc', 'example.com'])
    expect(status.log.map(entry => entry.action)).toEqual(['start "notepad"', 'start "calc"', 'start "https://example.com"'])
    expect(status).not.toHaveProperty('unavailable')
    const frame = await w.ctx.appRunner.frame({ ...session, app: 'example.com' })
    expect({ ...frame, png: [...frame.png] }).toEqual({ png: [137, 80, 78, 71], width: 320, height: 200 })
    await w.ctx.appRunner.hide(target)
    await w.ctx.appRunner.input({ ...target, event: { type: 'pointerDown', x: 1, y: 2, button: 'left' } })
    await w.ctx.appRunner.stop(target)
    expect(w.drivers[0]!.calls.slice(4)).toEqual(['hide t2', 'input t2 pointerDown', 'stop t2'])
    expect(w.drivers[1]!.calls).toEqual(['start https://example.com', 'observe t1', 'frame t1'])
    expect((await w.ctx.appRunner.status(session)).targets.map(entry => entry.name)).toEqual(['notepad', 'example.com'])
  })

  it('shows a target when its driver can', async () => {
    const w = await world(configWith(), ['app'], { canShow: true })
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    const target = { sessionId: 'session-seeing', app: 'notepad' }
    expect((await w.ctx.appRunner.status(target)).targets[0]?.canShow).toBe(true)
    await w.ctx.appRunner.show(target)
    expect(w.drivers[0]!.calls.at(-1)).toBe('show t1')
  })

  it('carries a refusal to the panel as it is', async () => {
    const w = await world(configWith(), ['app'], { errors: { input: new Error('seat busy') } })
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    const session = { sessionId: 'session-seeing' }
    const refused = await w.ctx.appRunner.show({ ...session, app: 'notepad' }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(RemoteError)
    expect(refused).toMatchObject({ code: 'appRunner/unsupported', message: 'notepad cannot be brought forward.', details: {} })
    await expect(w.ctx.appRunner.frame({ ...session, app: 'painter' })).rejects.toMatchObject({
      code: 'appRunner/unknown-app', message: 'There is no app named "painter" here. Running: "notepad".',
    })
    await expect(w.ctx.appRunner.input({ ...session, app: 'notepad', event: { type: 'keyDown', key: 'a' } })).rejects.toMatchObject({
      code: 'appRunner/failed', message: 'Could not forward input to notepad: seat busy',
    })
    await expect(w.ctx.appRunner.stop({ sessionId: 'session-bare', app: 'notepad' })).rejects.toMatchObject({
      code: 'appRunner/unknown-app', message: 'No app is running in this session. Start one with app_start.',
    })
  })
})

describe('events and cleanup', () => {
  it('tells the panel of every change, and closes a session\'s apps once the session is disposed', async () => {
    const w = await world(configWith(), ['app'])
    const changed: string[] = []
    w.ctx.on(APPS_CHANGED, (sessionId) => { changed.push(sessionId) })
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    expect(changed).toEqual(['session-seeing'])
    w.ctx.emit('session/disposed', agent.session)
    await vi.waitFor(() =>{  expect(w.drivers[0]!.calls).toEqual(['start notepad', 'observe t1', 'stop t1']) })
    expect(w.drivers[0]!.disposed).toBe(1)
    expect(await w.ctx.appRunner.status({ sessionId: 'session-seeing' })).toMatchObject({ targets: [], log: [] })
  })

  it('logs what could not be closed with a disposed session', async () => {
    const w = await world(configWith(), ['app'], { errors: { stop: 'still open' } })
    const warn = vi.spyOn(w.ctx.logger, 'warn').mockImplementation(() => {})
    const agent = await w.agent('seeing')
    await run(w, agent, 'app_start', { command: 'notepad' })
    await run(w, agent, 'app_start', { command: 'calc' })
    w.drivers[0]!.windows.get('t1')!.fails = new Error('busy')
    w.ctx.emit('session/disposed', agent.session)
    await vi.waitFor(() =>{  expect(warn).toHaveBeenCalledOnce() })
    expect(warn).toHaveBeenCalledWith('app-runner: closing the apps of a disposed session failed: busy; still open')
  })

  it('closes every target and driver when the plugin is disposed', async () => {
    const w = await world(configWith(), ['app', 'page'])
    await run(w, await w.agent('seeing'), 'app_start', { command: 'notepad' })
    await run(w, await w.agent('other'), 'app_start', { url: 'https://example.com' })
    await w.ctx.fiber.dispose()
    expect(w.drivers.map(driver => [driver.kind, driver.calls.at(-1), driver.disposed])).toEqual([
      ['app', 'stop t1', 1],
      ['page', 'stop t1', 1],
    ])
  })
})
