/**
 * @deepseek-ai/dsh-slr-unload — frees the SLR Runtime model's memory around
 * memory-heavy shell commands (fork addition; see FORK.md for the inventory
 * and the package README for the behavior contract).
 *
 * Three surfaces, one plugin: the `modelUnload` service whose presence makes
 * the shell tools advertise `unload_model`; the standing per-request shaper
 * that offers the flag only to the models configured for it; and the
 * around-dispatch/post-execute pair that unloads before a GPU-using or
 * flagged command, watches free memory while any foreground command runs,
 * and reports what happened in one marker line.
 * @module @deepseek-ai/dsh-slr-unload
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { registerRequestToolShaper } from '@deepseek-ai/dsh-agent-loop'
import { Config } from './config.ts'
import type { ConfigSnapshot } from './hook.ts'
import { createUnloadHooks } from './hook.ts'
import { resolveSlrTarget } from './endpoint.ts'
import { readSystemMemory } from './memory.ts'
import { unloadSlrModel } from './slr.ts'

/** Stable Cordis plugin name. */
export const name = 'slr-unload'

/** Required services: the tool pipeline, the settings document, and the provider directory. */
export const inject = ['tools', 'settings', 'llm']

export { Config } from './config.ts'

/**
 * fork(slr-unload): the presence marker the shell tools probe. Its shape
 * carries no behavior — everything this plugin does happens through the tool
 * pipeline events — but its presence is what makes `unload_model` exist.
 */
export interface ModelUnloadService {
  readonly slrUnload: true
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** fork(slr-unload): see {@link ModelUnloadService}. */
    modelUnload: ModelUnloadService
  }
}

/**
 * Drop the `unload_model` key from a tool's parameter schema, shallowly. The
 * request's `parameters` is the JSON Schema object, so the key lives under
 * `properties`.
 * @param tool - the tool schema the request carries.
 * @returns the tool without the flag, sharing every other reference.
 */
function withoutUnloadModel(tool: ToolSchema): ToolSchema {
  const properties: Record<string, unknown> = { ...(tool.parameters.properties as Record<string, unknown> | undefined ?? {}) }
  delete properties.unload_model
  return { ...tool, parameters: { ...tool.parameters, properties } }
}

/**
 * Mount the plugin: the service marker, the shaper, and the two listeners.
 * @param ctx - host context.
 * @param config - plugin config; every field is volatile and read per fire.
 */
export function apply(ctx: Context, config: Config): void {
  const readConfig = (): ConfigSnapshot => ({
    enabled: config.enabled.get(),
    gpuPatterns: config.gpuPatterns.get(),
    skipPatterns: config.skipPatterns.get(),
    reserveMb: config.reserveMb.get(),
    horizonMs: config.horizonMs.get(),
    minGrowthMb: config.minGrowthMb.get(),
    osBaselineMb: config.osBaselineMb.get(),
    busyWaitMs: config.busyWaitMs.get(),
    flagModels: config.flagModels.get(),
  })

  // The tools' schema gate is presence at their registration, so the marker
  // is provided unconditionally; the enabled toggle and the shaper decide
  // per request whether the flag survives onto a request.
  ctx.effect(() => ctx.reflect.provide('modelUnload', { slrUnload: true } satisfies ModelUnloadService))

  // fork(slr-unload): the standing shaper on the agent-loop's request-shaping
  // registry — the flag survives only for the configured models, and none of
  // it is offered anywhere while the plugin is disabled.
  const disposeShaper = registerRequestToolShaper({
    tools: (tools, selection) => {
      const values = readConfig()
      if (values.enabled && values.flagModels.includes(selection.model)) return tools
      return tools.map(tool => tool.name === 'bash' || tool.name === 'pwsh' ? withoutUnloadModel(tool) : tool)
    },
  })
  ctx.effect(() => disposeShaper)

  const hooks = createUnloadHooks({
    readConfig,
    findTarget: (agent, signal) => resolveSlrTarget(
      { settings: ctx.get('settings'), llm: ctx.get('llm') },
      agent,
      signal,
    ),
    unload: unloadSlrModel,
    readMemory: readSystemMemory,
    now: Date.now,
  })
  ctx.on('tools/execute', hooks.execute)
  ctx.on('tools/post-execute', hooks.postExecute)
}

/** Cordis loader shape: the plugin name, required services, and the {@link apply} mount. */
export default { name, inject, Config, apply }
