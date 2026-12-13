/**
 * @deepseek-ai/dsh-app-runner — the app tools: the model starts, reads and
 * drives programs and web pages where nothing it does covers the user's
 * screen or takes focus (fork addition; see FORK.md for the inventory and
 * the package README for the behavior contract).
 *
 * One plugin, three surfaces: the seven `app_*` tools, offered only to the
 * models the settings name; the `appRunner` remote the Apps panel calls; and
 * the `apps/changed` event that tells the panel to reload.
 * @module @deepseek-ai/dsh-app-runner
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { registerRequestToolShaper } from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type { ToolActivationContext } from '@deepseek-ai/dsh-tools'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { Config } from './config.ts'
import type { DriverTable } from './driver.ts'
import { driversFor } from './drivers.ts'
import { reasons } from './error.ts'
import { APPS_CHANGED } from './events.ts'
import { join } from 'node:path'
import { AppRunner } from './runner.ts'
import { AppRunnerService } from './service.ts'
import { createAppTools, type StoredImage } from './tools.ts'
import type { Image } from './types.ts'
import { requestLauncherPort } from './web/index.ts'

/** Stable Cordis plugin name; the settings live under the same namespace. */
export const name = 'app-runner'

/** Required services: the tool registry, the model catalog, and the spawner the desktops run under. */
export const inject = ['tools', 'llm', 'subprocess']

export { AppRunnerService } from './service.ts'
export { Config } from './config.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * The remote the Apps panel calls for one session — its targets and
     * action log, a target's window as PNG bytes, show and hide on the user's
     * request, stop, and the user's forwarded input. Nothing here is the
     * model's to call: no tool brings a target to the user's screen.
     */
    appRunner: AppRunnerService
  }
}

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
 * Mount the plugin: the runner, the seven tools behind their gate, the
 * request shaper, the remote, and the session cleanup.
 * @param ctx - host context.
 * @param config - plugin settings; every field is volatile and read per request.
 * @param drivers - the drivers this build can create; this machine's own when left out.
 */
export function apply(ctx: Context, config: Config, drivers: DriverTable = driversFor(ctx, config)): void {
  // Pages run in the bundled browser: when the settings keep them on, the
  // launcher's next start opens its browser with a debugging port and the
  // page driver's tabs join the user's own window. A home that cannot be
  // written keeps the driver's own headless browser instead.
  /* v8 ignore next 2 -- a home that cannot be written is a filesystem oddity; the message names the fallback. */
  if (config.browser.get() === 'bundled' && !requestLauncherPort(join(resolveDshHome(), 'app-runner'))) {
    ctx.logger.warn('app-runner: the browser port request could not be written; pages will run in a headless browser.')
  }
  const screenshots = new Screenshots(ctx)
  const runner = new AppRunner({
    drivers,
    maxElements: () => config.maxElements.get(),
    changed: (owner) => {
      ctx.emit(APPS_CHANGED, owner)
    },
  })
  ctx.effect(() => () => runner.dispose())
  ctx.on('session/disposed', (session) => {
    runner.release(session.id).catch((error: unknown) => {
      ctx.logger.warn(`app-runner: closing the apps of a disposed session failed: ${reasons(error)}`)
    })
  })

  const offered = async ({ modelSelection, signal }: ToolActivationContext): Promise<boolean> => {
    if (!config.enabled.get()) return false
    const models = config.models.get()
    if (models.length > 0 && !models.includes(modelSelection.model)) return false
    await screenshots.views(modelSelection).catch(() => false)
    signal.throwIfAborted()
    return true
  }
  for (const tool of createAppTools({ runner, store: (image, agent, signal) => screenshots.store(image, agent, signal) })) {
    ctx.tools.register(tool, { when: offered })
  }
  ctx.effect(() => registerRequestToolShaper({
    tools: (tools, selection) => screenshots.viewable(selection) ? tools : tools.map(withoutScreenshot),
  }))

  new AppRunnerService(ctx, runner)
}
