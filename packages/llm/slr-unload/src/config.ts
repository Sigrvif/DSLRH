/**
 * Plugin configuration for the model-unload plugin. Every field is volatile:
 * the watcher, the up-front rules, and the tool-shaper read the live values
 * per fire, so an options edit lands on the next command without remounting.
 *
 * fork(slr-unload): see the package README for what each knob bounds.
 * @module
 */

import type { Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

/**
 * The command substrings that mark a command as GPU-using. Matching is a
 * case-insensitive substring test on the command text: these names exist to
 * catch the GPU-bound tools a local model session plausibly launches, not to
 * parse a command line.
 */
export const DEFAULT_GPU_PATTERNS: readonly string[] = [
  'blender',
  'clinfo',
  'cuda',
  'cudnn',
  'glmark',
  'hashcat',
  'hipcc',
  'nvcc',
  'nvidia-smi',
  'rocminfo',
  'rocm-smi',
  'unigine',
  'vkcube',
  'vulkaninfo',
]

/**
 * The command substrings that mark a long-lived command: one whose end does
 * not follow from its process exiting cleanly. A GPU match on such a command
 * is not honored, because unloading around a process with no clear end would
 * leave the model unloaded for an unbounded time.
 */
export const DEFAULT_SKIP_PATTERNS: readonly string[] = [
  'watch',
  'serve',
  'server',
  'daemon',
  'dev',
  'start',
]

/** The live plugin configuration, resolved by the schema. */
export interface Config {
  /** Master switch; `false` provides no service, offers no flag, and watches nothing. */
  readonly enabled: Volatile<boolean>
  /** Command substrings that mark a command as GPU-using. */
  readonly gpuPatterns: Volatile<readonly string[]>
  /** Command substrings that mark a long-lived command the GPU rule skips. */
  readonly skipPatterns: Volatile<readonly string[]>
  /** Free memory at or below which the watcher fires immediately (MB). */
  readonly reserveMb: Volatile<number>
  /** How far ahead the pace rule projects free memory (ms). */
  readonly horizonMs: Volatile<number>
  /** The take-up a command must show before the pace rule may fire (MB). */
  readonly minGrowthMb: Volatile<number>
  /** The measured model footprint below which an unload frees nothing worth the reload (MB). */
  readonly minGainMb: Volatile<number>
  /** How long the unload waits for a busy model before continuing anyway (ms). */
  readonly busyWaitMs: Volatile<number>
  /** Model ids whose sessions see the `unload_model` tool flag. */
  readonly flagModels: Volatile<readonly string[]>
}

/** The shipped default of {@link Config.minGainMb}, mirrored by the hook's gate. */
export const DEFAULT_MIN_GAIN_MB = 512

/** Runtime schema for {@link Config}. */
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  gpuPatterns: z.array(z.string()).default([...DEFAULT_GPU_PATTERNS]).volatile(),
  skipPatterns: z.array(z.string()).default([...DEFAULT_SKIP_PATTERNS]).volatile(),
  reserveMb: z.number().step(1).min(64).default(1536).volatile(),
  horizonMs: z.number().step(1).min(100).max(60_000).default(3000).volatile(),
  minGrowthMb: z.number().step(1).min(1).default(256).volatile(),
  minGainMb: z.number().step(1).min(1).default(DEFAULT_MIN_GAIN_MB).volatile(),
  busyWaitMs: z.number().step(1).min(0).max(120_000).default(10_000).volatile(),
  flagModels: z.array(z.string()).default([]).volatile(),
})
