/**
 * The seven app tools. Every action returns the target's new state, so an
 * action costs the model one call.
 * @module
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { AppError, StaleError } from './error.ts'
import { render } from './observe.ts'
import type { AppRunner } from './runner.ts'
import type { Image, Observation } from './types.ts'

/** An image as a tool value carries it: the stored reference, and the size the model receives. */
export type StoredImage = {
  readonly width: number
  readonly height: number
  readonly attachment: { [Key in keyof ImageAttachmentRef]: ImageAttachmentRef[Key] }
}

/** What every app tool returns. */
type ToolValue = {
  readonly text: string
  readonly image?: StoredImage
}

/**
 * What the tools are built over: the runner, and where a screenshot goes for the model.
 */
export interface AppToolsOptions {
  readonly runner: AppRunner
  /** Stores a screenshot for the model; resolves undefined when this model cannot view images. */
  readonly store: (image: Image, agent: Agent, signal: AbortSignal) => Promise<StoredImage | undefined>
  /** Whether the model an agent runs can view screenshots; false when left out. */
  readonly viewable?: (agent: Agent) => boolean | Promise<boolean>
}

/** The agent a tool call runs for; a call without one is not the model's, and gets no app. */
function caller(execution: Readonly<ToolExecution>): Agent {
  if (execution.agent === undefined) throw new Error('The app tools need an agent-owned execution.')
  return execution.agent
}

/** What a refusal says to the model; a stale refusal brings the app's current state along. */
function refusal(error: unknown): ToolValue | undefined {
  if (error instanceof StaleError) return { text: `${error.message}\n${render(error.observation)}` }
  if (error instanceof AppError) return { text: error.message }
  return undefined
}

function renderValue(_args: unknown, value: JsonValue): ContentBlock[] {
  const { text, image } = value as ToolValue
  return image === undefined
    ? [{ type: 'text', text }]
    : [{ type: 'text', text }, { type: 'image', attachment: image.attachment }]
}

/**
 * The tools, ready for the registry. `show` has no tool: nothing the model can
 * call brings a target to the user's screen.
 * @param options - the runner the tools act through, and the store that keeps a screenshot for the model.
 * @returns the definitions, ready for the registry.
 */
export function createAppTools(options: AppToolsOptions): ToolDefinition[] {
  const { runner, store } = options
  /** The session a tool call belongs to. */
  const owner = (agent: Agent): SessionId => agent.session.id
  /** Runs one tool body for the agent that called it; a refusal becomes the tool's text instead of a failed call. */
  const run = async (
    execution: Readonly<ToolExecution>,
    body: (agent: Agent, signal: AbortSignal) => Promise<ToolValue>,
  ): Promise<JsonValue> => {
    try {
      return await body(caller(execution), execution.signal)
    } catch (error) {
      const refused = refusal(error)
      if (refused === undefined) throw error
      return refused
    }
  }
  /** The state as text, and with it the stored image when one was asked for and the model can view it. */
  const state = async (observation: Observation, screenshot: boolean, agent: Agent, signal: AbortSignal): Promise<ToolValue> => {
    let text = render(observation)
    let stored: StoredImage | undefined
    if (screenshot) {
      if (observation.image === undefined) {
        text += '\nNo screenshot could be taken.'
      } else {
        stored = await store(observation.image, agent, signal)
        if (stored === undefined) {
          text += '\nNo screenshot is included: this model cannot view images.'
        } else {
          const scaled = stored.width !== observation.image.width || stored.height !== observation.image.height
          text += `\nScreenshot: ${stored.width}x${stored.height} pixels${scaled ? `, scaled down from the ${observation.image.width}x${observation.image.height} window; positions above count in window pixels` : ''}.`
        }
      }
    }
    if (observation.elements.length === 0) {
      const canView = await options.viewable?.(agent) === true
      if (!canView) {
        text += '\nNo accessible elements were reported. This model cannot view screenshots, so the target cannot be inspected through its accessible controls; report that instead of retrying.'
      } else if (!screenshot) {
        text += '\nNo accessible elements were reported; call app_look with screenshot: true to see the window.'
      } else if (stored === undefined) {
        text += '\nNo accessible elements were reported, and no screenshot is available.'
      } else {
        text += '\nNo accessible elements were reported; the screenshot is the only view of the window.'
      }
    }
    return stored === undefined ? { text } : { text, image: stored }
  }
  const output = { type: 'json' } as const

  return [
    defineTool({
      name: 'app_start',
      description: 'Start a GUI program, or open a web page in a background browser tab, off the user\'s screen and without taking focus. Returns its first observation. Use `url` for web pages; do not pass a browser executable as `command`.',
      parameters: {
        command: { type: 'string', description: 'Program to run. Omit to open `url` instead; do not pass a browser executable here.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the program.' },
        cwd: { type: 'string', description: 'Working directory.' },
        url: { type: 'string', description: 'Web page to open in a background browser tab instead of a program.' },
        name: { type: 'string', description: 'Name for later calls. Default: the program\'s name.' },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async (agent) => {
        const { observation } = await runner.start(owner(agent), {
          ...(args.command === undefined ? {} : { command: args.command }),
          ...(args.args === undefined ? {} : { args: args.args }),
          ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
          ...(args.url === undefined ? {} : { url: args.url }),
          ...(args.name === undefined ? {} : { name: args.name }),
        })
        return state(observation, false, agent, execution.signal)
      }),
    }),
    defineTool({
      name: 'app_look',
      description: 'Show an app\'s or web page\'s UI as a numbered list of elements (role, name, value, state). Other tools refer to elements by these numbers.',
      parameters: {
        app: { type: 'string', description: 'Name of the app (from app_start).', required: true },
        element: { type: 'integer', description: 'List only this element and what is inside it.' },
        screenshot: { type: 'boolean', description: 'Also return an image of the window.' },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async (agent, signal) => {
        const observation = await runner.look(owner(agent), args.app, {
          ...(args.element === undefined ? {} : { element: args.element }),
          ...(args.screenshot === undefined ? {} : { screenshot: args.screenshot }),
        })
        return state(observation, args.screenshot === true, agent, signal)
      }),
    }),
    defineTool({
      name: 'app_click',
      description: 'Click an element or a position, or scroll. Returns the new observation.',
      parameters: {
        app: { type: 'string', description: 'Name of the app (from app_start).', required: true },
        element: { type: 'integer', description: 'Element to click.' },
        x: { type: 'integer', description: 'Position from the left of the window.' },
        y: { type: 'integer', description: 'Position from the top of the window.' },
        scroll: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll this way instead of clicking.' },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async (agent) => {
        const observation = await runner.click(owner(agent), args.app, {
          ...(args.element === undefined ? {} : { element: args.element }),
          ...(args.x === undefined ? {} : { x: args.x }),
          ...(args.y === undefined ? {} : { y: args.y }),
          ...(args.scroll === undefined ? {} : { scroll: args.scroll }),
        })
        return state(observation, false, agent, execution.signal)
      }),
    }),
    defineTool({
      name: 'app_type',
      description: 'Type text as on a keyboard. Returns the new observation.',
      parameters: {
        app: { type: 'string', description: 'Name of the app (from app_start).', required: true },
        text: { type: 'string', description: 'Text to type.', required: true },
        element: { type: 'integer', description: 'Replace the content of this editable element, instead of typing into the focused one.' },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async (agent) => {
        const observation = args.element === undefined
          ? await runner.type(owner(agent), args.app, args.text)
          : await runner.type(owner(agent), args.app, args.text, args.element)
        return state(observation, false, agent, execution.signal)
      }),
    }),
    defineTool({
      name: 'app_key',
      description: 'Press a key or a key combination. Returns the new observation.',
      parameters: {
        app: { type: 'string', description: 'Name of the app (from app_start).', required: true },
        key: { type: 'string', description: 'A key, or keys joined with +: Return, Tab, ctrl+s, alt+F4.', required: true },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async agent =>
        state(await runner.key(owner(agent), args.app, args.key), false, agent, execution.signal)),
    }),
    defineTool({
      name: 'app_go',
      description: 'Load a web page in a page target\'s browser tab. Returns the new observation.',
      parameters: {
        app: { type: 'string', description: 'Name of the app (from app_start).', required: true },
        url: { type: 'string', description: 'Address to load.', required: true },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async agent =>
        state(await runner.go(owner(agent), args.app, args.url), false, agent, execution.signal)),
    }),
    defineTool({
      name: 'app_stop',
      description: 'Close the app or page target and its program.',
      parameters: {
        app: { type: 'string', description: 'Name of the app (from app_start).', required: true },
      },
      output: { schema: output, render: renderValue },
      execute: (args, execution) => run(execution, async (agent) => {
        await runner.stop(owner(agent), args.app)
        return { text: `Closed ${args.app}.` }
      }),
    }),
  ]
}
