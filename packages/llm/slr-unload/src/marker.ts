/**
 * The model-facing marker: one line inserted into a shell tool result saying
 * what was unloaded and why, always BEFORE the trailing status markers so the
 * exit-code line stays last (the shared exit-status parse and the terminal
 * card's exit pill anchor on it).
 *
 * fork(slr-unload): see the package README for the marker contract.
 * @module
 */

/** Why the model was unloaded, or why the attempt failed. */
export type UnloadReason =
  | 'flag'
  | 'gpu'
  | 'reserve'
  | 'pace'
  | 'failed'

/** The trailing status markers a shell tool result may end with. */
const TRAILING_MARKER = /^\[(?:exit code: |killed by signal: |timed out|stopped: |sandbox[ :])/

/**
 * The marker line for one outcome.
 * @param reason - why the model was unloaded, or that the attempt failed.
 * @param detail - the failure reason, for the `failed` case.
 * @returns the model-facing line, without its trailing newline.
 */
export function unloadMarkerLine(reason: UnloadReason, detail: string): string {
  switch (reason) {
    case 'flag': return '[model unloaded before this command (you asked for it); it reloads on your next request]'
    case 'gpu': return '[model unloaded before this command (this command uses the GPU, which has no headroom to spare); it reloads on your next request]'
    case 'reserve': return '[model unloaded while this command ran (free memory reached the reserve); it reloads on your next request]'
    case 'pace': return '[model unloaded while this command ran (free memory was about to run out); it reloads on your next request]'
    case 'failed': return `[model unload failed (${detail}); the command ran with the model still loaded]`
  }
}

/**
 * Insert one line before a result's trailing status markers (and after the
 * body when the result ends with none). A result that is only markers gets
 * the line ahead of them; the exit-code line stays last either way.
 * @param text - the rendered result text.
 * @param line - the marker line to insert.
 * @returns the text with the line inserted before the trailing marker block.
 */
export function insertBeforeTrailingMarkers(text: string, line: string): string {
  const lines = text.split('\n')
  let end = lines.length
  while (end > 0 && TRAILING_MARKER.test(lines[end - 1] ?? '')) end--
  lines.splice(end, 0, line)
  return lines.join('\n')
}
