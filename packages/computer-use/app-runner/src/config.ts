/**
 * Settings of the app tools, under the `app-runner` namespace. Every field is
 * volatile: the tools' gate reads the live values for each request, and the
 * drivers read theirs when a desktop starts.
 * @module
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/** The compositor a Linux desktop runs: the archive's own, or one installed on the machine. */
export type Compositor = 'bundled' | 'installed'

/** Whether pages run in the bundled browser. */
export type Browser = 'bundled' | 'off'

/** The live settings, resolved by the schema. */
export interface Config {
  /** Master switch; `false` offers the tools to no model. */
  readonly enabled: Volatile<boolean>
  /** Models that get the tools; empty means every model. */
  readonly models: Volatile<readonly string[]>
  /** The most elements one observation lists. */
  readonly maxElements: Volatile<number>
  /** The private desktop's size, as `width x height`. */
  readonly screen: Volatile<string>
  /** The compositor a Linux desktop runs. */
  readonly compositor: Volatile<Compositor>
  /** Where the compositor runtime sits; empty means the archive's own place. */
  readonly compositorPath: Volatile<string>
  /** The graphics card's render node; empty means the machine's default. */
  readonly gpuDevice: Volatile<string>
  /** Whether pages run in the bundled browser. */
  readonly browser: Volatile<Browser>
}

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  models: z.array(z.string()).default([]).volatile(),
  maxElements: z.number().step(1).min(10).max(2000).default(400).volatile(),
  screen: z.string().default('1280x800').volatile(),
  compositor: z.union([z.const('bundled'), z.const('installed')]).default('bundled').volatile(),
  compositorPath: z.string().default('').volatile(),
  gpuDevice: z.string().default('').volatile(),
  browser: z.union([z.const('bundled'), z.const('off')]).default('bundled').volatile(),
})
