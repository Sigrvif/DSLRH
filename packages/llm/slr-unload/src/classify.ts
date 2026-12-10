/**
 * Command classification for the up-front rules: does the command plausibly
 * use the GPU, and is it the kind of long-lived command whose end does not
 * follow from its process exiting. Both answers are case-insensitive
 * substring tests on the command text — a classification, not a parse.
 *
 * fork(slr-unload): see the package README for the rule tables.
 * @module
 */

/**
 * Whether the command text names a GPU-using tool.
 * @param command - the command text the model asked to run.
 * @param patterns - the configurable GPU markers; matching is a case-insensitive substring test.
 * @returns whether any marker occurs in the command.
 */
export function isGpuCommand(command: string, patterns: readonly string[]): boolean {
  const flat = command.toLowerCase()
  return patterns.some(pattern => pattern !== '' && flat.includes(pattern.toLowerCase()))
}

/**
 * Whether the command text names a long-lived command (a watcher, a server, a
 * dev start). Such a command has no clear end, so the GPU rule declines it:
 * unloading around it would leave the model unloaded for an unbounded time.
 * @param command - the command text the model asked to run.
 * @param patterns - the configurable long-lived markers; matching is a case-insensitive substring test.
 * @returns whether any marker occurs in the command.
 */
export function isLongLivedCommand(command: string, patterns: readonly string[]): boolean {
  const flat = command.toLowerCase()
  return patterns.some(pattern => pattern !== '' && flat.includes(pattern.toLowerCase()))
}

/**
 * The up-front reason for one command, if any: the model flag, else a GPU
 * match on a command that is not long-lived.
 * @param options - the command text, whether the model set the flag, and the live rule tables.
 * @returns the reason, or undefined when neither rule applies.
 */
export function upFrontReason(options: {
  command: string
  flagged: boolean
  gpuPatterns: readonly string[]
  skipPatterns: readonly string[]
}): 'flag' | 'gpu' | undefined {
  if (options.flagged) return 'flag'
  if (isGpuCommand(options.command, options.gpuPatterns)
    && !isLongLivedCommand(options.command, options.skipPatterns)) return 'gpu'
  return undefined
}
