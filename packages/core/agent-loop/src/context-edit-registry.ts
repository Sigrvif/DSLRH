/** fork(context-editor): session-scoped tool/parameter overrides applied at request
 * finalization. The Context Editor package registers lookups at boot; agent-loop
 * itself never imports that package — this registry is the only coupling. */

import type { GenerateOptions, LlmCallConfig } from '@deepseek-ai/dsh-llm'

/** Per-session request-shaping hooks, registered by the Context Editor. */
export interface ContextEditOverrides {
  /** Shape the request's tool list (removals and schema edits). */
  tools?: (tools: NonNullable<GenerateOptions['tools']>) => NonNullable<GenerateOptions['tools']>
  /** Merge whitelisted parameter fields into the finalized call config. */
  params?: (config: LlmCallConfig) => LlmCallConfig
}

const registry = new Map<string, ContextEditOverrides>()

/**
 * Install or clear the overrides for one session.
 * @param sessionId - the session whose request finalization reads the overrides.
 * @param overrides - the hooks to install, or undefined to clear the registration.
 */
export function registerContextEditOverrides(sessionId: string, overrides: ContextEditOverrides | undefined): void {
  if (overrides === undefined) registry.delete(sessionId)
  else registry.set(sessionId, overrides)
}

/**
 * The overrides registered for a session, if any.
 * @param sessionId - the session to look up.
 * @returns the installed overrides, or undefined when none are registered.
 */
export function lookupContextEditOverrides(sessionId: string): ContextEditOverrides | undefined {
  return registry.get(sessionId)
}

/** fork(slr-unload): standing per-request tool shapers, registered by any
 * composed plugin (the model-unload plugin shapes the shell tools' schema per
 * model). Unlike the session-scoped overrides above, these apply to EVERY
 * request the loop builds, run after them, and carry their own disposer — the
 * agent-loop never imports the registering package; this list is the only
 * coupling, on the file that already owns request-shaping hooks. */
/** One request's provider and model, as the loop dispatches them. */
export interface RequestToolShaperSelection {
  /** The provider route the request dispatches to. */
  provider: string
  /** The model id the request dispatches for. */
  model: string
}

/** One standing per-request tool shaper; see the fork block above. */
export interface RequestToolShaper {
  /**
   * Shape the request's tool list; returns the list the request carries.
   * @param tools - the request's tool schemas as built so far.
   * @param selection - the provider and model this request dispatches to.
   */
  tools: (tools: NonNullable<GenerateOptions['tools']>, selection: RequestToolShaperSelection) => NonNullable<GenerateOptions['tools']>
}

const shapers = new Set<RequestToolShaper>()

/**
 * Register a standing tool shaper.
 * @param shaper - the hooks to apply to every request's tool list.
 * @returns the disposer removing the registration.
 */
export function registerRequestToolShaper(shaper: RequestToolShaper): () => void {
  shapers.add(shaper)
  return () => { shapers.delete(shaper) }
}

/**
 * The standing shapers in registration order.
 * @returns the live registrations; the loop applies them after the session's own overrides.
 */
export function requestToolShapers(): readonly RequestToolShaper[] {
  return [...shapers]
}
