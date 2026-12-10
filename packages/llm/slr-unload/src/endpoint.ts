/**
 * From a session to the SLR Runtime that serves it. The chain: the session's
 * current model selection names a provider route; the provider directory
 * names the settings namespace and path that configure it; the settings
 * document holds that route's `baseURL`. The endpoint only counts when it is
 * a loopback address AND answers `/v1/models` with the SLR Runtime
 * fingerprint for this exact model — so a cloud session never triggers an
 * unload even while a real SLR Runtime runs on the same machine.
 *
 * fork(slr-unload): see the package README for the evidence chain.
 * @module
 */

import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-llm'
import { fetchModelMemory, probeSlrEndpoint } from './slr.ts'

/** The runtime endpoint one session's model is served through. */
export interface SlrTarget {
  /** The runtime's origin (`http://127.0.0.1:1234`). */
  readonly origin: string
  /** The model id to unload (the session's own model id). */
  readonly modelId: string
  /**
   * The model's measured footprint (`GET /memory`, SLR Translator ≥ 3.094):
   * system RAM and VRAM the loaded child holds, and whether it is loaded at
   * all. Undefined when the runtime predates the route or the read failed —
   * the callers then fall back to their class-based judgments.
   */
  readonly ramMb?: number
  readonly vramMb?: number
  readonly loaded?: boolean
}

/**
 * The session face this module reads: the current model selection only.
 * Structural, so tests stub it without mounting an agent registry.
 */
export interface SelectionFace {
  readonly model: {
    readonly current: () => { readonly provider: string; readonly model: string } | undefined
  }
}

/** The settings descriptor face this module reads (ns → whole volatile value). */
interface SettingsDescribeFace {
  readonly describe: () => readonly { readonly ns: string; readonly value: unknown }[]
}

/** The provider-directory face this module reads. */
interface LlmDirectoryFace {
  readonly listConfigurableProviders: () => readonly {
    readonly provider: string
    readonly settingsNs: string
    readonly settingsPath: readonly string[]
  }[]
}

/** The service faces the resolution walks, probed off the context. */
export interface EndpointServices {
  readonly settings: SettingsDescribeFace | undefined
  readonly llm: LlmDirectoryFace | undefined
}

/**
 * Whether a base URL points at this machine. Only a loopback host can be the
 * same llama.cpp server the command will compete with.
 * @param baseURL - the configured provider endpoint.
 * @returns whether the host is loopback.
 */
function isLoopbackBaseURL(baseURL: string): boolean {
  try {
    const url = new URL(baseURL)
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1' || url.hostname === 'localhost'
      : false
  } catch {
    return false
  }
}

/**
 * Walk a settings path over a namespace's volatile value.
 * @param value - the namespace's whole value.
 * @param path - the directory entry's settings path (`['providers', route]`).
 * @returns the node, or undefined when any step is missing.
 */
function nodeAtPath(value: unknown, path: readonly string[]): unknown {
  let node: unknown = value
  for (const key of path) {
    if (typeof node !== 'object' || node === null) return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/**
 * Resolve the SLR endpoint serving one session's current model, if any.
 * @param services - the settings and llm faces (either may be absent in a bare composition).
 * @param agent - the session's selection face.
 * @param signal - cancellation, shared with the command's own.
 * @returns the target, or undefined when the session is not on an SLR Runtime model.
 */
export async function resolveSlrTarget(
  services: EndpointServices,
  agent: SelectionFace | undefined,
  signal: AbortSignal,
): Promise<SlrTarget | undefined> {
  if (services.settings === undefined || services.llm === undefined) return undefined
  const selection = agent?.model.current()
  if (selection === undefined) return undefined
  const entry = services.llm.listConfigurableProviders()
    .find(candidate => candidate.provider === selection.provider)
  if (entry === undefined || entry.settingsNs === '' || entry.settingsPath.length === 0) return undefined
  const descriptor = services.settings.describe().find(candidate => candidate.ns === entry.settingsNs)
  if (descriptor === undefined) return undefined
  const profile = nodeAtPath(descriptor.value, entry.settingsPath)
  const baseURL = typeof profile === 'object' && profile !== null
    && typeof (profile as Record<string, unknown>).baseURL === 'string'
    ? (profile as Record<string, unknown>).baseURL as string
    : undefined
  if (baseURL === undefined || !isLoopbackBaseURL(baseURL)) return undefined
  const origin = new URL(baseURL).origin
  const modelsUrl = `${baseURL.replace(/\/+$/, '')}/models`
  if (!await probeSlrEndpoint(modelsUrl, selection.model, signal)) return undefined
  // The measured footprint rides the target whenever the runtime serves it
  // (≥ 3.094); undefined fields mean unknown, and the callers keep their
  // class-based judgments.
  const memory = await fetchModelMemory(origin, selection.model, signal)
  return {
    origin,
    modelId: selection.model,
    ...memory === undefined ? {} : {
      ramMb: memory.ramMb,
      vramMb: memory.vramMb,
      loaded: memory.loaded,
    },
  }
}
