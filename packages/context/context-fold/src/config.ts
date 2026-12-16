/** Plugin configuration schema and resolution. @module */

import z from '@deepseek-ai/schemastery'
import type { ResolvedFoldConfig } from './tools.ts'

/** Plugin config: every knob has a documented default; see the package README. */
export const Config: z<ResolvedFoldConfig> = z.object({
  enabled: z.boolean().default(true),
  keepLast: z.number().step(1).min(1).default(8),
  minFoldChars: z.number().step(1).default(2000),
  minSummaryChars: z.number().step(1).default(200),
  decompressCapChars: z.number().step(1).default(24000),
  searchLimit: z.number().step(1).default(8),
  // One growth nudge per this fraction of the context window of NEW tokens
  // since the last baseline (the pressure-ratio nudge is independent). 10% is
  // ~26k on a 262k window and 100k on a 1M window.
  nudgeGrowthRatio: z.number().default(0.1),
  pressureNudgeRatio: z.number().default(0.75),
  // Nudge phrasing escalates with usage: informational below nudgeAdviseRatio
  // (small models otherwise fold needlessly early) and below nudgeInfoMaxTokens;
  // demanding from nudgeDemandRatio only while remaining tokens are under the
  // demand cap; urgent past 90% only while remaining tokens are under the
  // urgent cap. The remaining-token caps keep a 1M window advisory while it
  // still has ample headroom.
  nudgeAdviseRatio: z.number().default(0.4),
  nudgeInfoMaxTokens: z.number().step(1).default(200000),
  nudgeDemandRatio: z.number().default(0.7),
  nudgeDemandRemainingTokens: z.number().step(1).default(150000),
  nudgeUrgentRemainingTokens: z.number().step(1).default(64000),
})

/**
 * Resolve raw plugin config into the complete fold configuration.
 * @param input - schemastery-processed config (or a partial in tests).
 * @returns every field populated.
 */
export function resolveConfig(input: unknown): ResolvedFoldConfig {
  // Loader config is schemastery-processed before apply(); tests pass partials.
  const resolved = Config(input as never)
  if (!(resolved.nudgeAdviseRatio > 0 && resolved.nudgeAdviseRatio < resolved.nudgeDemandRatio)
    || resolved.nudgeDemandRatio > 1) {
    throw new TypeError(
      'context-fold: nudgeAdviseRatio must be positive and below nudgeDemandRatio, '
      + `and nudgeDemandRatio must not exceed 1 (got ${String(resolved.nudgeAdviseRatio)} / ${String(resolved.nudgeDemandRatio)})`,
    )
  }
  if (!(resolved.nudgeGrowthRatio > 0 && resolved.nudgeGrowthRatio <= 1)) {
    throw new TypeError(`context-fold: nudgeGrowthRatio must be positive and at most 1 (got ${String(resolved.nudgeGrowthRatio)})`)
  }
  if (!(resolved.pressureNudgeRatio > 0 && resolved.pressureNudgeRatio <= 1)) {
    throw new TypeError(`context-fold: pressureNudgeRatio must be positive and at most 1 (got ${String(resolved.pressureNudgeRatio)})`)
  }
  if (!Number.isSafeInteger(resolved.nudgeInfoMaxTokens) || resolved.nudgeInfoMaxTokens <= 0) {
    throw new TypeError(
      `context-fold: nudgeInfoMaxTokens must be a positive integer (got ${String(resolved.nudgeInfoMaxTokens)})`,
    )
  }
  if (!Number.isSafeInteger(resolved.nudgeDemandRemainingTokens) || resolved.nudgeDemandRemainingTokens <= 0) {
    throw new TypeError(
      `context-fold: nudgeDemandRemainingTokens must be a positive integer (got ${String(resolved.nudgeDemandRemainingTokens)})`,
    )
  }
  if (!Number.isSafeInteger(resolved.nudgeUrgentRemainingTokens) || resolved.nudgeUrgentRemainingTokens <= 0) {
    throw new TypeError(
      `context-fold: nudgeUrgentRemainingTokens must be a positive integer (got ${String(resolved.nudgeUrgentRemainingTokens)})`,
    )
  }
  if (resolved.nudgeUrgentRemainingTokens > resolved.nudgeDemandRemainingTokens) {
    throw new TypeError(
      `context-fold: nudgeUrgentRemainingTokens must not exceed nudgeDemandRemainingTokens (got ${String(resolved.nudgeUrgentRemainingTokens)} / ${String(resolved.nudgeDemandRemainingTokens)})`,
    )
  }
  return resolved
}
