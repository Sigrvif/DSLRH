/**
 * Settings of the app tools, under the `app-runner` namespace. Every field is
 * volatile: the tools' gate reads the live values for each request.
 * @module
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** The live settings, resolved by the schema. */
export interface Config {
  /** Master switch; `false` offers the tools to no model. */
  readonly enabled: Volatile<boolean>
  /** Models that get the tools; empty means every model. */
  readonly models: Volatile<readonly string[]>
  /** The most elements one observation lists. */
  readonly maxElements: Volatile<number>
}

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  models: z.array(z.string()).default([]).volatile(),
  maxElements: z.number().step(1).min(10).max(2000).default(400).volatile(),
})
