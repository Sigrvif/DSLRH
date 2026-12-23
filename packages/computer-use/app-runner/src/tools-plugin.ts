/**
 * @deepseek-ai/dsh-app-runner/tools — the preset-scoped half of the app
 * tools: the seven `app_*` tools and their per-model screenshot shaper.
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
import type { ToolActivationContext } from '@deepseek-ai/dsh-tools'
import type {} from './service.ts'
import { createAppTools, type StoredImage } from './tools.ts'
import type { Image } from './types.ts'

/** Stable Cordis plugin name for the preset-scoped tool half. */
export const name = 'app-runner-tools'

/** Required services: the tool registry, the model catalog, and the host app runner. */
export const inject = ['tools', 'llm', 'appRunner']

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
  private readonly known: Map<string, boolean>

  constructor(ctx: Context) {
    this.ctx = ctx
    this.pending = new Map()
    this.known = new Map()
  }

  /** Whether the model can view images, when that is known already; false before. */
  viewable(selection: Selection): boolean {
    return this.known.get(Screenshots.key(selection)) === true
  }

  /** Resolves whether the model can view images; once per provider and model. */
  views(selection: Selection): Promise<boolean> {
    const key = Screenshots.key(selection)
    let answer = this.pending.get(key)
    if (answer === undefined) {
      answer = this.resolve(selection)
        .then((viewable) => {
          this.known.set(key, viewable)
          return viewable
        })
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
    return info.inputModalities?.includes('image') === true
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
  })) {
    ctx.tools.register(tool, { when: offered })
  }
  ctx.effect(() => registerRequestToolShaper({
    tools: (tools, selection) => screenshots.viewable(selection) ? tools : tools.map(withoutScreenshot),
  }))
}
