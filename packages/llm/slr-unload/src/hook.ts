/**
 * The tool-pipeline listeners: the around-dispatch hook that unloads before a
 * GPU-using or flagged command and watches free memory while any foreground
 * command runs, and the post-execute hook that reports what happened in one
 * marker line.
 *
 * The unload never breaks a command: an unreachable runtime, a busy model
 * past its wait cap, or any error is recorded and the command proceeds. At
 * most one unload happens per command — later requests reload the model.
 *
 * fork(slr-unload): the around-dispatch seam is the one the tool timeout
 * policy already rides; see the package README for the trigger rules.
 * @module
 */

import type { PostToolDecision, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { UnloadReason } from './marker.ts'
import { insertBeforeTrailingMarkers, unloadMarkerLine } from './marker.ts'
import { readSystemMemory, type MemoryReader } from './memory.ts'
import { upFrontReason } from './classify.ts'
import { unloadSlrModel } from './slr.ts'
import type { SlrTarget, SelectionFace } from './endpoint.ts'

/**
 * The resolved configuration snapshot one hook fire reads. The volatile
 * getters are dereferenced once per fire so a single command sees one
 * consistent set of rules.
 */
export interface ConfigSnapshot {
  readonly enabled: boolean
  readonly gpuPatterns: readonly string[]
  readonly skipPatterns: readonly string[]
  readonly reserveMb: number
  readonly horizonMs: number
  readonly minGrowthMb: number
  readonly minGainMb: number
  readonly busyWaitMs: number
  readonly flagModels: readonly string[]
}

/** The command arguments this plugin reads off a bash/pwsh call. */
interface CommandArgs {
  readonly command?: unknown
  readonly run_in_background?: unknown
  readonly unload_model?: unknown
}

/** A command call whose arguments name a non-empty command. */
type ForegroundCommand = CommandArgs & { readonly command: string }

/** The execution face the hooks read; structural, so tests need no agent registry. */
export interface HookExecution {
  readonly name: string
  readonly callId: string
  readonly signal: AbortSignal
  readonly arguments: unknown
  readonly agent?: SelectionFace | undefined
}

/** What one command's state recorded, read back by the post-execute hook. */
interface CallState {
  /** The unload that landed, with its reason for the marker. */
  unloaded?: { readonly reason: Exclude<UnloadReason, 'failed'> }
  /** The unload that failed, with its reason for the marker. */
  failed?: { readonly detail: string }
}

/** The unload call: one round trip that frees the model's memory. */
export type UnloadFn = (
  origin: string,
  modelId: string,
  options: { readonly busyWaitMs: number },
  signal: AbortSignal,
) => Promise<{ ok: boolean; detail: string }>

/** The post-execute listener face the registry hands its decisions through. */
export type PostExecuteFn = (
  exec: HookExecution,
  result: Readonly<ToolExecutionResult>,
  next: () => Promise<PostToolDecision>,
) => Promise<PostToolDecision>

/** The live dependencies the hooks run against; production wires the real ones. */
export interface HookDeps {
  /** The live configuration snapshot, read per fire. */
  readonly readConfig: () => ConfigSnapshot
  /** The SLR endpoint serving the session's model, or undefined when there is none. */
  readonly findTarget: (agent: SelectionFace | undefined, signal: AbortSignal) => Promise<SlrTarget | undefined>
  /** The unload call. */
  readonly unload: UnloadFn
  /** The memory reader. */
  readonly readMemory: MemoryReader
  /** The clock, in milliseconds. */
  readonly now: () => number
  /** The watcher poll cadence. */
  readonly pollMs?: number
}

/** The tools whose foreground calls this plugin may unload around. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh'])

/** The watcher's default poll cadence: fast enough to win the race, cheap enough to leave on. */
const DEFAULT_POLL_MS = 50



/**
 * The measured total footprint of the target's model, when the runtime
 * reported one (`GET /memory`).
 * @param target - the SLR endpoint and model.
 * @returns the footprint in MB, or undefined when unmeasured.
 */
function measuredGainMb(target: SlrTarget): number | undefined {
  if (target.ramMb === undefined && target.vramMb === undefined) return undefined
  return (target.ramMb ?? 0) + (target.vramMb ?? 0)
}

/** One running watcher: its interval handle and how to stop it. */
interface Watcher {
  stop(): void
}

/** Parse the execution's arguments as command arguments. */
function argsOf(exec: HookExecution): CommandArgs {
  if (typeof exec.arguments !== 'object' || exec.arguments === null) return {}
  return exec.arguments
}

/**
 * Whether this execution is a foreground bash/pwsh command call this plugin
 * may act on, narrowing the arguments to one with a command string.
 * @param exec - the pending execution.
 * @param args - the parsed arguments.
 * @returns whether to consider the call, with the command narrowed.
 */
function isForegroundCommand(exec: HookExecution, args: CommandArgs): args is ForegroundCommand {
  if (!COMMAND_TOOLS.has(exec.name)) return false
  if (typeof args.command !== 'string' || args.command.length === 0) return false
  if (args.run_in_background === true) return false
  return true
}

/**
 * The memory-pressure watcher: samples free memory every poll, fires once
 * when free memory reaches the reserve or, at the command's current take-up
 * pace, is about to within the horizon. The caller has already gated the
 * watcher on the measured model footprint, so every tick's fire is a fire
 * worth the reload. Firing awaits the unload before stopping, so the
 * command's race is against the actual free.
 * @param deps - the live dependencies.
 * @param config - the snapshot this watcher runs under.
 * @param target - the SLR endpoint and model.
 * @param signal - the command's own cancellation, shared with the unload.
 * @param onUnloaded - called with the reason once the unload settles.
 * @returns the watcher to stop when the command ends.
 */
function startWatcher(
  deps: HookDeps,
  config: ConfigSnapshot,
  target: SlrTarget,
  signal: AbortSignal,
  onUnloaded: (reason: Extract<UnloadReason, 'reserve' | 'pace'>) => void,
): Watcher {
  const baseline = deps.readMemory()
  const startedAt = deps.now()
  let fired = false
  const timer = setInterval(() => {
    if (fired) return
    const reading = deps.readMemory()
    const elapsedMs = Math.max(1, deps.now() - startedAt)
    let reason: Extract<UnloadReason, 'reserve' | 'pace'> | undefined
    if (reading.freeMb <= config.reserveMb) {
      reason = 'reserve'
    } else {
      const dropMb = baseline.freeMb - reading.freeMb
      if (dropMb >= config.minGrowthMb) {
        const paceMbPerMs = dropMb / elapsedMs
        const projectedMb = reading.freeMb - paceMbPerMs * config.horizonMs
        if (projectedMb <= config.reserveMb) reason = 'pace'
      }
    }
    if (reason === undefined) return
    fired = true
    stop()
    void deps.unload(target.origin, target.modelId, { busyWaitMs: config.busyWaitMs }, signal)
      .then((outcome) => { if (outcome.ok) onUnloaded(reason) })
      .catch(() => {})
  }, deps.pollMs ?? DEFAULT_POLL_MS)
  if (typeof timer.unref === 'function') timer.unref()
  function stop(): void { clearInterval(timer) }
  return { stop }
}

/**
 * Create the two listeners. The execute hook resolves the session's SLR
 * target once per call, unloads up front when a rule says so, starts the
 * watcher, delegates, and stops the watcher; the post-execute hook inserts
 * the marker line into a successful foreground result and forgets the state.
 * @param deps - the live dependencies.
 * @returns both listeners, ready for `ctx.on`.
 */
export function createUnloadHooks(deps: HookDeps): {
  execute: (exec: HookExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
  postExecute: PostExecuteFn
} {
  const states = new Map<string, CallState>()
  const execute = async (exec: HookExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> => {
    const args = argsOf(exec)
    if (!isForegroundCommand(exec, args)) return next()
    const config = deps.readConfig()
    if (!config.enabled) return next()
    let target: SlrTarget | undefined
    try {
      target = await deps.findTarget(exec.agent, exec.signal)
    } catch {
      target = undefined
    }
    if (target === undefined) return next()
    const state: CallState = {}
    states.set(exec.callId, state)
    const flagged = args.unload_model === true
    const reason = upFrontReason({
      command: args.command,
      flagged,
      gpuPatterns: config.gpuPatterns,
      skipPatterns: config.skipPatterns,
    })
    // The measured gate. The model's footprint comes from `GET /memory`;
    // when the runtime reports it, an unload that frees less than
    // `minGainMb` is skipped outright (nothing worth the reload), and a
    // model that is not loaded at all has nothing to free. When the runtime
    // predates the route or the read fails, the class-based up-front rules
    // keep firing (VRAM may be full — the tested judgment) and the blind
    // watcher stays quiet.
    const gainMb = measuredGainMb(target)
    const measured = gainMb !== undefined
    let watcher: Watcher | undefined
    try {
      if (target.loaded === false) {
        // Measured unloaded: nothing to free, and the command runs against a
        // runtime whose model is already down.
        return await next()
      }
      if (reason !== undefined && gainMb !== undefined && gainMb < config.minGainMb) return await next()
      if (reason !== undefined) {
        const outcome = await deps.unload(target.origin, target.modelId, { busyWaitMs: config.busyWaitMs }, exec.signal)
        if (outcome.ok) state.unloaded = { reason }
        else state.failed = { detail: outcome.detail }
      } else if (measured && gainMb >= config.minGainMb) {
        // Watched only under measurement (never blind), only when the
        // measured footprint clears the gain floor, and only for commands
        // the up-front rules did not already cover: `reason` is undefined
        // here exactly when neither class rule matched.
        watcher = startWatcher(deps, config, target, exec.signal, (watchReason) => {
          const live = states.get(exec.callId)
          if (live !== undefined && live.unloaded === undefined) live.unloaded = { reason: watchReason }
        })
      }
      return await next()
    } finally {
      watcher?.stop()
    }
  }
  const postExecute = async (
    exec: HookExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const state = states.get(exec.callId)
    if (state === undefined) return next()
    states.delete(exec.callId)
    const decision = await next()
    if (decision.kind !== 'accept' || result.isError) return decision
    const block = result.content[0]
    if (block === undefined || block.type !== 'text') return decision
    const line = state.unloaded !== undefined
      ? unloadMarkerLine(state.unloaded.reason, '')
      : state.failed !== undefined ? unloadMarkerLine('failed', state.failed.detail) : undefined
    if (line === undefined) return decision
    return {
      kind: 'accept',
      content: [{ type: 'text', text: insertBeforeTrailingMarkers(block.text, line) }],
      ...decision.additionalContexts !== undefined ? { additionalContexts: decision.additionalContexts } : {},
    }
  }
  return { execute, postExecute }
}

/** Re-exported so the production wiring stays on one import root. */
export { readSystemMemory, unloadSlrModel }
