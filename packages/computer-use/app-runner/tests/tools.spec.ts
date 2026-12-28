/** fork(apps): the seven tools over the runner and a fake driver — what each
 * returns to the model, and that a refusal is text and not a failed call. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { afterEach, describe, expect, it } from 'vitest'
import { AppRunner } from '../src/runner.ts'
import { createAppTools, type StoredImage } from '../src/tools.ts'
import type { Image } from '../src/types.ts'
import { el, fakeDriver, image, type FakeDriver, type FakeDriverOptions } from './fake-driver.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** The reference the store hands back for every screenshot. */
const REF: ImageAttachmentRef = {
  attachmentId: AttachmentId('a'.repeat(64)), mediaType: 'image/png', bytes: 4, width: 320, height: 200,
}

const text = (value: string): ContentBlock => ({ type: 'text', text: value })

interface Fixture {
  readonly agent: Agent
  readonly driver: FakeDriver
  readonly tools: ReadonlyMap<string, ToolDefinition>
  /** Every screenshot handed to the store. */
  readonly stored: Image[]
}

type Store = (shot: Image) => Promise<StoredImage | undefined>

/** A store that keeps the screenshot's size. */
const keepSize: Store = async shot => ({ width: shot.width, height: shot.height, attachment: { ...REF } })

/** The tools over one fake app driver; the store keeps the screenshot's size unless told otherwise. */
async function fixture(options: FakeDriverOptions = {}, store: Store = keepSize): Promise<Fixture> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await mountAgentLoopTestHarness(ctx)
  const driver = fakeDriver(options)
  const stored: Image[] = []
  const tools = new Map(createAppTools({
    runner: new AppRunner({ drivers: { app: async () => driver }, maxElements: () => 400 }),
    store: async (shot, agent, signal) => {
      stored.push(shot)
      expect(agent.session.id).toBe(SessionId('tools-test'))
      expect(signal.aborted).toBe(false)
      return store(shot)
    },
  }).map(tool => [tool.name, tool]))
  const { agent } = await ctx.agents.create({ sessionId: SessionId('tools-test') })
  return { agent, driver, tools, stored }
}

/** Runs one tool as a model call would, and returns what the model receives; `'none'` leaves the call without an agent. */
async function call(f: Fixture, name: string, args: JsonValue, agent: Agent | 'none' = f.agent): Promise<ContentBlock[]> {
  const tool = f.tools.get(name)
  if (tool === undefined) throw new Error(`there is no tool named ${name}`)
  const callId = ToolCallId('call-1')
  const exec: ToolRunContext = {
    callId, rootCallId: callId, name, arguments: args,
    ...(agent === 'none' ? {} : { agent }),
    signal: new AbortController().signal,
    token: Symbol('execution') as ToolExecutionToken,
    deferContext() {},
    concludeTurn() {},
  }
  return tool.output.render(args, await tool.execute(args, exec) as JsonValue)
}

const FIRST = 'app "notepad" — window "notepad"\n[1] button "OK"\n[2] text'

describe('the app tools', () => {
  it('describe apps and pages clearly, point page work at url, and warn against browser executables', async () => {
    const f = await fixture()
    expect(f.tools.get('app_start')?.description).toContain('background browser tab')
    expect(f.tools.get('app_start')?.description).toContain('without taking focus')
    expect(f.tools.get('app_start')?.description).toContain('do not pass a browser executable')
    expect(f.tools.get('app_look')?.description).toContain('web page')
    expect(f.tools.get('app_go')?.description).toContain('browser tab')
    expect(f.tools.get('app_stop')?.description).toContain('page target')
  })

  it('start a program and return its first observation', async () => {
    const f = await fixture()
    expect(await call(f, 'app_start', { command: '/usr/bin/notepad', args: ['notes.txt'], cwd: '/tmp', name: 'notes' })).toEqual([
      text('app "notes" — window "/usr/bin/notepad"\n[1] button "OK"\n[2] text'),
    ])
    expect(f.driver.calls).toEqual(['start /usr/bin/notepad notes.txt cwd=/tmp', 'observe t1'])
    expect(await call(f, 'app_start', { command: 'notepad' })).toEqual([text(FIRST)])
  })

  it('look, inside one element, and with a screenshot for a model that views images', async () => {
    const f = await fixture()
    await call(f, 'app_start', { command: 'notepad' })
    f.driver.windows.get('t1')!.image = image()
    expect(await call(f, 'app_look', { app: 'notepad', element: 1 })).toEqual([text(
      'app "notepad" — window "notepad" — inside [1] button "OK"\n[1] button "OK"',
    )])
    expect(f.stored).toEqual([])
    expect(await call(f, 'app_look', { app: 'notepad', screenshot: true })).toEqual([
      text(`${FIRST}\nScreenshot: 320x200 pixels.`),
      { type: 'image', attachment: REF },
    ])
    expect(f.stored.map(shot => [shot.width, shot.height, [...shot.data]])).toEqual([[320, 200, [137, 80, 78, 71]]])
  })

  it('say when the screenshot was scaled down for the model', async () => {
    const f = await fixture({}, async shot => ({ width: shot.width / 2, height: shot.height / 2, attachment: { ...REF } }))
    await call(f, 'app_start', { command: 'notepad' })
    f.driver.windows.get('t1')!.image = image()
    expect(await call(f, 'app_look', { app: 'notepad', screenshot: true })).toEqual([
      text(`${FIRST}\nScreenshot: 160x100 pixels, scaled down from the 320x200 window; positions above count in window pixels.`),
      { type: 'image', attachment: REF },
    ])
  })

  it('say when no screenshot could be taken, or the model cannot view images', async () => {
    const silent = await fixture()
    await call(silent, 'app_start', { command: 'notepad' })
    expect(await call(silent, 'app_look', { app: 'notepad', screenshot: true })).toEqual([text(`${FIRST}\nNo screenshot could be taken.`)])
    expect(silent.stored).toEqual([])
    const blind = await fixture({}, async () => undefined)
    await call(blind, 'app_start', { command: 'notepad' })
    blind.driver.windows.get('t1')!.image = image()
    expect(await call(blind, 'app_look', { app: 'notepad', screenshot: true })).toEqual([text(
      `${FIRST}\nNo screenshot is included: this model cannot view images.`,
    )])
  })

  it('pass each action on and return the new observation', async () => {
    const f = await fixture()
    await call(f, 'app_start', { command: 'notepad' })
    const fresh = [text(FIRST)]
    expect(await call(f, 'app_click', { app: 'notepad', element: 2 })).toEqual(fresh)
    expect(await call(f, 'app_click', { app: 'notepad', x: 10, y: 20 })).toEqual(fresh)
    expect(await call(f, 'app_click', { app: 'notepad', scroll: 'up' })).toEqual(fresh)
    expect(await call(f, 'app_type', { app: 'notepad', text: 'hello' })).toEqual(fresh)
    expect(await call(f, 'app_type', { app: 'notepad', text: 'hello', element: 1 })).toEqual(fresh)
    expect(await call(f, 'app_key', { app: 'notepad', key: 'ctrl+s' })).toEqual(fresh)
    expect(await call(f, 'app_go', { app: 'notepad', url: 'https://example.com' })).toEqual(fresh)
    expect(f.driver.calls.filter(called => !called.startsWith('observe'))).toEqual([
      'start notepad',
      'click t1 {"ref":"text"}',
      'click t1 {"x":10,"y":20}',
      'click t1 {"scroll":"up"}',
      'type t1 "hello"',
      'type t1 "hello" OK',
      'key t1 ctrl+s',
      'go t1 https://example.com',
    ])
    expect(await call(f, 'app_stop', { app: 'notepad' })).toEqual([text('Closed notepad.')])
    expect(f.driver.calls.at(-1)).toBe('stop t1')
  })

  it('give a refusal as text, not as a failed call', async () => {
    const f = await fixture()
    expect(await call(f, 'app_click', { app: 'notepad', element: 1 })).toEqual([text('No app is running in this session. Start one with app_start.')])
    expect(await call(f, 'app_start', {})).toEqual([text('app_start needs command or url.')])
    await call(f, 'app_start', { command: 'notepad' })
    expect(await call(f, 'app_look', { app: 'painter' })).toEqual([text('There is no app named "painter" here. Running: "notepad".')])
    expect(await call(f, 'app_click', { app: 'notepad' })).toEqual([text('app_click needs element, or x and y, or scroll.')])
    expect(await call(f, 'app_look', { app: 'notepad', element: 7 })).toEqual([text(
      'There is no element [7] in what you last saw, which has 2. Call app_look for the current list.',
    )])
    // A stale number brings the app's current state along.
    f.driver.windows.get('t1')!.elements = [el('button', 'Cancel')]
    expect(await call(f, 'app_click', { app: 'notepad', element: 1 })).toEqual([text(
      'The app changed since you last looked at it, so nothing was done. This is its current state:\napp "notepad" — window "notepad"\n[1] button "Cancel"',
    )])
    expect(f.driver.calls.filter(called => called.startsWith('click'))).toEqual([])
  })

  it('refuse a web page action in a program, and a program that cannot be read', async () => {
    const native = await fixture({ noGo: true })
    await call(native, 'app_start', { command: 'notepad' })
    expect(await call(native, 'app_go', { app: 'notepad', url: 'https://example.com' })).toEqual([text(
      'app_go needs a web page. Start a web page with app_start { url }; a browser launched as a program is not a page target.',
    )])
    const broken = await fixture({ brokenAtStart: true })
    expect(await call(broken, 'app_start', { command: 'nope' })).toEqual([text('Could not read nope after starting it: no tree')])
  })

  it('fail the call when storing the screenshot fails, or no agent owns the app', async () => {
    const f = await fixture({}, async () => { throw new Error('disk full') })
    await call(f, 'app_start', { command: 'notepad' })
    f.driver.windows.get('t1')!.image = image()
    await expect(call(f, 'app_look', { app: 'notepad', screenshot: true })).rejects.toThrow('disk full')
    await expect(call(f, 'app_start', { command: 'x' }, 'none')).rejects.toThrow('The app tools need an agent-owned execution.')
  })
})
