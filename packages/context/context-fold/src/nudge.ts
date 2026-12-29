/**
 * Growth and pressure nudges: per-step notices telling the model when to
 * consider folding.
 *
 * The notice rides `agent/pre-step` like dsh's own model-switch notice; those
 * messages persist as durable user-role snapshots, so every nudge leaves one
 * short notice row in the log (bounded below by the cadence, swept up by later
 * folds). Cadence follows acp-kernel's nudge discipline
 * (https://github.com/ranxianglei/billion-context, MIT + attribution term):
 * at most one nudge per full threshold of NEW growth - a fold landing re-arms
 * the baseline but not the growth gate (the model just acted), while a
 * SUBSTANTIAL context shrink WITHOUT a model fold (the engine's own
 * compaction, a large editor exclusion) re-arms everything: the world changed
 * under us. Small downward drift of the pressure estimate is not a shrink:
 * the tool-result pruner rewrites oversized results and token estimates move
 * between steps, so any downward tick re-arming the baseline would silence
 * the growth cadence for the rest of a long session (observed: exactly one
 * growth nudge after a fold, then none for the remainder of a 100k-token
 * run). A shrink counts only when it is large enough to be an event.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContextFormed, UserMessage } from '@deepseek-ai/dsh-llm'
import { createUserMessage, wrapSystemReminder } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { deriveFoldRecords, type FoldRecord } from './fold.ts'
import { reminderTier } from './status.ts'
import type { ResolvedFoldConfig } from './tools.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'context-fold': { kind: 'context-fold' } & ContextFormed
  }
}

interface NudgeState {
  baseline: number
  lastPressure: number
  /** Pressure at the last fired nudge; absent until the first nudge or after an external-shrink reset. */
  lastNudgePressure: number | undefined
  /** Fold count when the last nudge fired; a later fold ends the urgent tier's every-step repeat. */
  lastNudgeFoldCount: number
  foldCount: number
  /** What last set the growth baseline, so the usage sentence never claims a fold that did not happen. */
  baselineReason: 'start' | 'fold' | 'shrink'
}

type BaselineReason = NudgeState['baselineReason']

const NUDGE_SUMMARY = 'context pressure nudge'
const NUDGE_USAGE_PATTERN = new RegExp(
  'Context usage: ~([\\d,]+) of [\\d,]+ \\(\\d+%\\), ~[\\d,]+ tokens free, '
  + 'grown ~([\\d,]+) (since the last fold|since the last context reduction|since this session began)\\.',
)

/** A downward pressure move smaller than this is estimate drift, not an event. */
const EXTERNAL_SHRINK_MIN_TOKENS = 2_000
/** …and it must also move the pressure by at least this fraction to re-arm. */
const EXTERNAL_SHRINK_RATIO = 0.1

function formatTokens(value: number): string {
  return value.toLocaleString('en-US')
}

function nudgeMessage(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: wrapSystemReminder(text) }],
    source: { kind: 'context-fold', form: 'notice', summary },
  })
}

function messageText(message: UserMessage): string {
  return message.content
    .map(block => typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '')
    .join('')
}

function parseNudgeText(text: string): { pressure: number; baseline: number; reason: BaselineReason } | undefined {
  const match = NUDGE_USAGE_PATTERN.exec(text)
  if (match === null) return undefined
  const pressure = Number((match[1] ?? '').replaceAll(',', ''))
  const grown = Number((match[2] ?? '').replaceAll(',', ''))
  if (!Number.isFinite(pressure) || !Number.isFinite(grown)) return undefined
  const reason: BaselineReason = match[3] === 'since the last fold'
    ? 'fold'
    : match[3] === 'since the last context reduction' ? 'shrink' : 'start'
  return { pressure, baseline: Math.max(0, pressure - grown), reason }
}

function nudgePressureOf(event: SessionEvent): { pressure: number; baseline: number; reason: BaselineReason } | undefined {
  if (event.type !== 'user/message') return undefined
  const { source } = event.data
  if (source.kind !== 'context-fold' || source.form !== 'notice' || source.summary !== NUDGE_SUMMARY) return undefined
  return parseNudgeText(messageText(event.data))
}

/** Latest pressure reading recorded before a fold: a nudge or the assistant request that saw it. */
function pressureBefore(events: readonly SessionEvent[], beforeSeq: number): number | undefined {
  let latestSeq = -1
  let pressure: number | undefined
  const consider = (seq: number, value: number | undefined): void => {
    if (value === undefined || !Number.isFinite(value) || seq <= latestSeq) return
    latestSeq = seq
    pressure = value
  }
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq >= beforeSeq) continue
    if (event.type === 'assistant/message') {
      const usage = event.data.usage
      if (usage !== undefined) {
        consider(seq, usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
      }
      continue
    }
    const nudge = nudgePressureOf(event)
    if (nudge !== undefined) consider(seq, nudge.pressure)
  }
  return pressure
}

/** Rebuild the in-memory cadence from durable notices and fold records after a restart. */
function recoverState(
  events: readonly SessionEvent[],
  records: readonly FoldRecord[],
  pressureTokens: number,
): NudgeState | undefined {
  const foldCount = records.length
  let latestNudge: { seq: number; pressure: number; baseline: number; reason: BaselineReason } | undefined
  for (const event of events) {
    const nudged = nudgePressureOf(event)
    if (nudged !== undefined) latestNudge = { seq: Number(event.seq), ...nudged }
  }
  const lastFold = records.at(-1)
  if (lastFold === undefined && latestNudge === undefined) return undefined
  if (lastFold !== undefined && (latestNudge === undefined || Number(lastFold.checkpointSeq) > latestNudge.seq)) {
    const before = pressureBefore(events, Number(lastFold.checkpointSeq))
    const baseline = before === undefined
      ? pressureTokens
      : Math.max(0, before - (lastFold.foldedTokens - lastFold.summaryTokens))
    return {
      baseline,
      lastPressure: pressureTokens,
      // Reset the growth gate at the fold baseline, matching a live fold; an
      // urgent tier must earn a fresh nudge after new growth.
      lastNudgePressure: baseline,
      lastNudgeFoldCount: Math.max(0, foldCount - 1),
      foldCount,
      baselineReason: 'fold',
    }
  }
  if (latestNudge === undefined) return undefined
  return {
    baseline: latestNudge.baseline,
    lastPressure: pressureTokens,
    lastNudgePressure: latestNudge.pressure,
    lastNudgeFoldCount: foldCount,
    foldCount,
    baselineReason: latestNudge.reason,
  }
}

function decide(
  session: Session,
  config: ResolvedFoldConfig,
  pressureTokens: number,
  contextWindow: number | undefined,
  states: WeakMap<Session, NudgeState>,
): UserMessage | undefined {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const events = session.snapshotEvents()
  const records = deriveFoldRecords(events)
  const foldCount = records.length
  let state = states.get(session)
  if (state === undefined) {
    state = recoverState(events, records, pressureTokens) ?? {
      baseline: pressureTokens,
      lastPressure: pressureTokens,
      lastNudgePressure: undefined,
      lastNudgeFoldCount: foldCount,
      foldCount,
      baselineReason: 'start',
    }
  }
  if (foldCount !== state.foldCount) {
    // A model fold landed: growth restarts from the folded-down pressure, and
    // the growth gate stays armed - the urgent tier's every-step repeat stops
    // until a fresh nudge fires after new growth.
    state.baseline = pressureTokens
    state.lastNudgePressure = pressureTokens
    state.foldCount = foldCount
    state.baselineReason = 'fold'
  } else if (state.lastPressure - pressureTokens >= EXTERNAL_SHRINK_MIN_TOKENS
    && state.lastPressure - pressureTokens >= state.lastPressure * EXTERNAL_SHRINK_RATIO) {
    // The context shrank substantially with no model fold - engine compaction
    // or a large editor exclusion. Everything re-arms: one fresh nudge is
    // allowed if still tight. Smaller downward moves are estimate drift (see
    // the module comment); they leave the baseline and the gate alone.
    state.baseline = pressureTokens
    state.lastNudgePressure = undefined
    state.baselineReason = 'shrink'
  }
  state.lastPressure = pressureTokens
  states.set(session, state)

  if (contextWindow === undefined || contextWindow <= 0) return undefined
  const growth = pressureTokens - state.baseline
  const ratio = pressureTokens / contextWindow
  if (ratio < config.nudgeMinRatio) return undefined
  const threshold = contextWindow * config.nudgeGrowthRatio
  const triggered = growth >= threshold || ratio >= config.pressureNudgeRatio
  if (!triggered) return undefined
  const tier = reminderTier(pressureTokens, contextWindow, config)
  const repeatUrgent = tier === 'urgent' && state.lastNudgeFoldCount === state.foldCount
  if (state.lastNudgePressure !== undefined
    && pressureTokens - state.lastNudgePressure < threshold
    && !repeatUrgent) {
    return undefined
  }
  state.lastNudgePressure = pressureTokens
  state.lastNudgeFoldCount = state.foldCount

  const remaining = Math.max(0, contextWindow - pressureTokens)
  const baselineLabel = state.baselineReason === 'fold'
    ? 'since the last fold'
    : state.baselineReason === 'shrink'
      ? 'since the last context reduction'
      : 'since this session began'
  const usage = `Context usage: ~${formatTokens(pressureTokens)} of ${formatTokens(contextWindow)} (${Math.floor(ratio * 100)}%), ~${formatTokens(remaining)} tokens free, grown ~${formatTokens(Math.max(0, growth))} ${baselineLabel}.`
  return nudgeMessage(
    `${usage} ${nudgeInstruction(tier, remaining)}`,
    NUDGE_SUMMARY,
  )
}

/**
 * The reminder's urgency follows measured usage: informational until either
 * the advise ratio or the info token cap is reached, advisory until either the
 * demand ratio or the demand token threshold is reached, and urgent from the
 * configured urgent ratio (default 85%). The same boundaries apply to every
 * window size, so a large window escalates at the same usage levels as a small
 * one.
 */
function nudgeInstruction(tier: 'informational' | 'advisory' | 'demanding' | 'urgent', remaining: number): string {
  if (tier === 'urgent') {
    return `Call compress NOW: fold the oldest consumed ranges you no longer need verbatim, keeping the protected tail (one compress call per batch) — only ~${formatTokens(remaining)} tokens remain in the window. acp_status shows details.`
  }
  if (tier === 'demanding') {
    return `Compress the oldest consumed ranges you no longer need verbatim now (one compress call per batch). Only ~${formatTokens(remaining)} tokens remain in the window. acp_status shows details.`
  }
  if (tier === 'informational') {
    return 'Context is accumulating; no action is needed yet. When older messages are no longer needed verbatim, you can call compress to fold them into a summary you write — the originals stay readable via decompress. acp_status shows details.'
  }
  return 'Consider calling compress on older consumed ranges once you no longer need them verbatim (one compress call per batch). acp_status shows details.'
}

/**
 * Install the fold nudge listener on a context.
 * @param ctx - plugin context; the optional tokenMeter service supplies pressure.
 * @param config - resolved fold configuration.
 * @returns disposer removing the listener.
 */
export function installNudge(ctx: Context, config: ResolvedFoldConfig): () => void {
  const states = new WeakMap<Session, NudgeState>()
  return ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    // fork(context-editor): the projected occupancy, not the raw sample —
    // between requests the surface grows (and folds shrink it), and the nudge
    // must read the pressure the next request will actually see.
    const meter = ctx.get('tokenMeter') as
      | { contextPressure?: (session: Session) => { pressureTokens?: number; projectedTokens?: number; contextWindow?: number } }
      | undefined
    const pressure = meter?.contextPressure?.(agent.session)
    const pressureTokens = pressure?.projectedTokens ?? pressure?.pressureTokens
    if (pressureTokens === undefined) return decision
    const notice = decide(agent.session, config, pressureTokens, pressure?.contextWindow, states)
    if (notice === undefined) return decision
    return { ...decision, messages: [...decision.messages, notice] }
  })
}
