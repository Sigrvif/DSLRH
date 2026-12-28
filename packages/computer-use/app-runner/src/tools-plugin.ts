/**
 * @deepseek-ai/dsh-app-runner/tools — the preset-scoped half of the app
 * tools: the seven `app_*` tools and their per-model screenshot shaper.
 * The same half registers the tool-scoped model guidance section while
 * those tools are offered.
 *
 * The host `app-runner` plugin owns the runner, the remote, and the live
 * settings; this plugin registers the tools in the presets that include it,
 * so the minimal preset keeps its persona-only roster.
 * @module @deepseek-ai/dsh-app-runner/tools
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { registerRequestToolShaper } from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolActivationContext } from '@deepseek-ai/dsh-tools'
import type {} from './service.ts'
import { createAppTools, type StoredImage } from './tools.ts'
import type { Image } from './types.ts'

/** Stable Cordis plugin name for the preset-scoped tool half. */
export const name = 'app-runner-tools'

/** Required services: the tool registry, the model catalog, the prompt registry, and the host app runner. */
export const inject = ['tools', 'llm', 'appRunner', 'systemPrompt']

/** The guidance for a model that can view screenshots. */
const APPS_GUIDANCE_VISUAL = 'Use the app tools for interactive GUI programs and web pages: '
  + '`app_start { command, args, cwd }` starts a program and `app_start { url }` opens a background browser tab; '
  + 'do not launch a browser executable as `command`. '
  + 'They run off-screen and without taking focus; nothing these tools do raises a window, switches tabs, or moves focus. '
  + 'Every action returns the target\'s fresh element list; `app_look` with `screenshot: true` also returns a window image, '
  + '`app_click`/`app_type`/`app_key`/`app_go` act on it, and `app_stop` closes it. '
  + 'Prefer these tools over shell launching or `web_fetch` for interactive GUI programs and pages. '
  + 'If `app_look` returns no elements, the target exposes no accessible UI; use a screenshot or report that.'

/** The guidance for a model that cannot view screenshots. */
const APPS_GUIDANCE_TEXT = 'Use the app tools for interactive GUI programs and web pages: '
  + '`app_start { command, args, cwd }` starts a program and `app_start { url }` opens a background browser tab; '
  + 'do not launch a browser executable as `command`. '
  + 'They run off-screen and without taking focus; nothing these tools do raises a window, switches tabs, or moves focus. '
  + 'Every action returns the target\'s fresh element list; use `app_look` to inspect, '
  + '`app_click`/`app_type`/`app_key`/`app_go` to act, and `app_stop` to close it. '
  + 'Prefer these tools over shell launching or `web_fetch` for interactive GUI programs and pages. '
  + 'These tools are text-first for this model because it cannot view screenshots: '
  + 'if `app_look` reports no accessible elements, the target cannot be inspected — report that and stop instead of retrying.'

/** The model a request runs for. */
interface Selection {
  readonly provider: string
  readonly model: string
}

/** The exact model a tool call runs for: the session's route, or what its agent was created with. */
function selectionOf(agent: Agent): Selection | undefined {
  const routed = agent.session.requestHeader()?.config
  const provider = routed?.provider ?? agent.options.provider
  const model = routed?.model ?? agent.options.model
  return provider === undefined || model === undefined ? undefined : { provider, model }
}

/** Which models can view images, and where a screenshot is stored for them. */
class Screenshots {
  private readonly ctx: Context
  private readonly pending: Map<string, Promise<boolean>>

  constructor(ctx: Context) {
    this.ctx = ctx
    this.pending = new Map()
  }

  /** Whether the model can view images, when that is known already; false before. */
  viewable(selection: Selection): boolean {
    return this.ctx.appRunner.cachedImageViewing(selection.provider, selection.model) === true
  }

  /** Resolves whether the model can view images; once per provider and model. */
  views(selection: Selection): Promise<boolean> {
    const cached = this.ctx.appRunner.cachedImageViewing(selection.provider, selection.model)
    if (cached !== undefined) return Promise.resolve(cached)
    const key = Screenshots.key(selection)
    let answer = this.pending.get(key)
    if (answer === undefined) {
      answer = this.resolve(selection)
        .catch((error: unknown) => {
          this.pending.delete(key)
          throw error
        })
      this.pending.set(key, answer)
    }
    return answer
  }

  private static key(selection: Selection): string {
    return `${selection.provider}\n${selection.model}`
  }

  private async resolve(selection: Selection): Promise<boolean> {
    const info = await this.ctx.llm.resolveModelInfo(selection.provider, selection.model)
    const viewable = info.inputModalities?.includes('image') === true
    this.ctx.appRunner.rememberImageViewing(selection.provider, selection.model, viewable)
    return viewable
  }

  /** Stores one screenshot for the model; undefined when this model cannot view images. */
  async store(image: Image, agent: Agent, signal: AbortSignal): Promise<StoredImage | undefined> {
    const attachments = this.ctx.get('attachments')
    const selection = selectionOf(agent)
    if (attachments === undefined || selection === undefined) return undefined
    if (!(await this.views(selection))) return undefined
    signal.throwIfAborted()
    const [reference] = await attachments.saveImages([{ data: image.data, mediaType: 'image/png' }])
    if (reference === undefined) throw new Error('The attachment store returned no reference for the screenshot.')
    signal.throwIfAborted()
    const request = await attachments.readImageRequest(
      reference,
      this.ctx.llm.imageRequestTarget(selection.provider, selection.model, reference),
      signal,
    )
    return { width: request.width, height: request.height, attachment: reference }
  }
}

/** `app_look` without `screenshot`, for a model that cannot view images. */
function withoutScreenshot(tool: ToolSchema): ToolSchema {
  if (tool.name !== 'app_look') return tool
  const { screenshot: _screenshot, ...properties } = (tool.parameters.properties ?? {}) as Record<string, unknown>
  return { ...tool, parameters: { ...tool.parameters, properties } }
}

/**
 * Mount the tool half in the calling preset scope: the seven tools behind
 * their live settings gate and the per-model screenshot request shaper.
 * @param ctx - preset-scoped context.
 */
export function apply(ctx: Context): void {
  const screenshots = new Screenshots(ctx)
  const offered = async ({ modelSelection, signal }: ToolActivationContext): Promise<boolean> => {
    if (!ctx.appRunner.enabled()) return false
    const models = ctx.appRunner.models()
    if (models.length > 0 && !models.includes(modelSelection.model)) return false
    await screenshots.views(modelSelection).catch(() => false)
    signal.throwIfAborted()
    return true
  }
  for (const tool of createAppTools({
    runner: ctx.appRunner.toolsRunner,
    store: (image, agent, signal) => screenshots.store(image, agent, signal),
    viewable: async (agent) => {
      const selection = selectionOf(agent)
      if (selection === undefined) return false
      return await screenshots.views(selection).catch(() => false)
    },
  })) {
    ctx.tools.register(tool, { when: offered })
  }
  ctx.systemPrompt.section({
    name: 'tool:app_runner',
    order: ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),
    interpolate: false,
    text: ({ scope, toolSet, modelSelection }) => {
      if (ctx.tools.get('app_start', scope, toolSet) === undefined) return ''
      return modelSelection !== undefined && screenshots.viewable(modelSelection) ? APPS_GUIDANCE_VISUAL : APPS_GUIDANCE_TEXT
    },
  })
  ctx.effect(() => registerRequestToolShaper({
    tools: (tools, selection) => screenshots.viewable(selection) ? tools : tools.map(withoutScreenshot),
  }))
}
