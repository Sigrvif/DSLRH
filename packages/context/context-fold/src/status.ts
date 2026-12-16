/**
 * Context usage reporting for folds: pressure, window, ledger, guidance.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { deriveFoldRecords } from './fold.ts'
import type { FoldRecord } from './fold.ts'
import { formattedPreservedLabels, summaryPreview } from './summary.ts'
import type { ResolvedFoldConfig } from './tools.ts'

/** Tier thresholds shared by nudges and `acp_status`. */
export type FoldReminderPolicy = Pick<ResolvedFoldConfig,
  'nudgeAdviseRatio' | 'nudgeInfoMaxTokens' | 'nudgeDemandRatio'
  | 'nudgeDemandRemainingTokens' | 'nudgeUrgentRemainingTokens'>

/**
 * Which reminder tier applies to a measured pressure.
 * @param pressureTokens - projected visible context tokens.
 * @param contextWindow - model context window.
 * @param config - tier thresholds from the fold configuration.
 * @returns informational, advisory, demanding, or urgent.
 */
export function reminderTier(
  pressureTokens: number,
  contextWindow: number,
  config: FoldReminderPolicy,
): 'informational' | 'advisory' | 'demanding' | 'urgent' {
  const ratio = pressureTokens / contextWindow
  const remaining = Math.max(0, contextWindow - pressureTokens)
  if (ratio < config.nudgeAdviseRatio && pressureTokens < config.nudgeInfoMaxTokens) return 'informational'
  if (ratio >= 0.9 && remaining <= config.nudgeUrgentRemainingTokens) return 'urgent'
  if (ratio >= config.nudgeDemandRatio && remaining <= config.nudgeDemandRemainingTokens) return 'demanding'
  return 'advisory'
}

/** Everything acp_status and nudges report, derived live. */
export interface FoldUsage {
  pressureTokens: number | undefined
  contextWindow: number | undefined
  foldCount: number
  foldedTokens: number
  records: FoldRecord[]
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

/**
 * Read one session's usage: token-meter pressure (with the model-info window
 * as fallback), plus the fold ledger derived from the log.
 * @param ctx - context carrying optional tokenMeter and llm services.
 * @param session - the session to report on.
 * @returns usage with absent numbers left undefined — never guessed.
 */
export async function foldUsage(ctx: Context, session: Session): Promise<FoldUsage> {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const records = deriveFoldRecords(session.snapshotEvents())
  // fork(context-editor): occupancy answers for the next request — the
  // projected figure carries the surface's signed movement since the provider
  // sample (a fold's own savings among it), which the raw sample cannot see.
  const meter = ctx.get('tokenMeter') as
    | { contextPressure?: (session: Session) => { pressureTokens?: number; projectedTokens?: number; contextWindow?: number } }
    | undefined
  const pressure = meter?.contextPressure?.(session) ?? {}
  let contextWindow = pressure.contextWindow
  if (contextWindow === undefined) {
    const route = session.requestHeader()?.config
    const llm = ctx.get('llm') as
      | { resolveModelInfo?: (provider: string, model: string) => Promise<{ contextWindow?: number }> }
      | undefined
    if (route !== undefined && llm?.resolveModelInfo !== undefined) {
      // Advisory only: a failing lookup must not break the status report.
      contextWindow = await llm.resolveModelInfo(route.provider, route.model)
        .then(info => info.contextWindow)
        .catch(() => undefined)
    }
  }
  return {
    pressureTokens: pressure.projectedTokens ?? pressure.pressureTokens,
    contextWindow,
    foldCount: records.length,
    foldedTokens: records.reduce((sum, record) => sum + record.foldedTokens, 0),
    records,
  }
}

/**
 * One-line usage summary for receipts and nudges.
 * @param usage - from {@link foldUsage}.
 * @returns a single `Context now: …` line; unknown numbers render as `unknown`.
 */
export function usageLine(usage: FoldUsage): string {
  const used = usage.pressureTokens === undefined ? 'unknown' : `~${formatCount(usage.pressureTokens)}`
  const window = usage.contextWindow === undefined ? 'unknown' : formatCount(usage.contextWindow)
  const ratio = usage.pressureTokens !== undefined && usage.contextWindow !== undefined
    ? ` (${Math.floor((usage.pressureTokens / usage.contextWindow) * 100)}%)`
    : ''
  const free = usage.pressureTokens !== undefined && usage.contextWindow !== undefined
    ? `, ~${formatCount(Math.max(0, usage.contextWindow - usage.pressureTokens))} tokens free`
    : ''
  return `Context now: ${used} of ${window}${ratio}${free}`
}

/**
 * One ledger line describing a fold's span, token delta, checkpoint, topic, and preserved labels.
 * @param record - fold record derived from the log.
 * @returns a single markdown-ish bullet line.
 */
export function foldLedgerLine(record: FoldRecord): string {
  const count = record.shadowedSeqs.length
  const first = record.shadowedSeqs[0]
  const last = record.shadowedSeqs[count - 1]
  const span = count === 0 || first === undefined || last === undefined
    ? 'seqs none (0 msgs)'
    : `seqs ${String(Number(first))}..${String(Number(last))} (${String(count)} msgs)`
  const delta = record.foldedTokens - record.summaryTokens
  const deltaText = delta >= 0 ? `saved ~${formatCount(delta)}` : `grew ~${formatCount(-delta)}`
  const parts = [
    `- ${record.foldId.slice(0, 8)}`,
    span,
    `folded ~${formatCount(record.foldedTokens)} -> summary ~${formatCount(record.summaryTokens)} (${deltaText})`,
    `checkpoint seq ${String(Number(record.checkpointSeq))}`,
    `topic: ${summaryPreview(record.summaryText)}`,
  ]
  const preserved = formattedPreservedLabels(record.summaryText)
  if (preserved !== undefined) parts.push(`preserved: ${preserved}`)
  return parts.join('  ')
}

/**
 * Render the full status report: usage line, fold ledger oldest-first, and
 * guidance from the same headroom-aware tiers as the fold nudges.
 * @param usage - from {@link foldUsage}.
 * @param config - tier thresholds from the fold configuration.
 * @returns markdown-ish plain text for the acp_status tool result.
 */
export function renderStatus(usage: FoldUsage, config: FoldReminderPolicy): string {
  const lines: string[] = [usageLine(usage)]
  if (usage.records.length === 0) {
    lines.push('No folds yet.')
  } else {
    lines.push(`Folds: ${String(usage.foldCount)} (folded ~${formatCount(usage.foldedTokens)} tokens)`)
    for (const record of usage.records) {
      lines.push(foldLedgerLine(record))
    }
  }
  const pressureTokens = usage.pressureTokens
  const contextWindow = usage.contextWindow
  if (pressureTokens === undefined || contextWindow === undefined || contextWindow <= 0) {
    lines.push('Guidance: window size unknown; fold by need, not by percentage.')
  } else {
    const remaining = Math.max(0, contextWindow - pressureTokens)
    const tier = reminderTier(pressureTokens, contextWindow, config)
    if (tier === 'urgent') {
      lines.push(`Guidance: context is nearly full (~${formatCount(remaining)} tokens free) - call compress NOW on the oldest consumed ranges; keep the protected tail.`)
    } else if (tier === 'demanding') {
      lines.push(`Guidance: context is filling (~${formatCount(remaining)} tokens free) - call compress on the oldest consumed ranges you no longer need verbatim.`)
    } else {
      lines.push('Guidance: healthy - fold older consumed ranges when you no longer need them verbatim.')
    }
  }
  return lines.join('\n')
}
