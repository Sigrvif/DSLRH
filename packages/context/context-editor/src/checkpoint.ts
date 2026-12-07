/** Compaction-checkpoint frame recognition for the Context tab (fork context-editor).
 *
 * Every fold producer — the engine's compaction, the model's `compress` tool,
 * the tab's own Condense — lands the same durable shape: one user message whose
 * source is `compact-checkpoint` and whose content is `[preamble +
 * <compacted-summary>] + summary blocks + [</compacted-summary>]`, replacing
 * the shadowed range. The tab projects such a row from its summary alone (the
 * framing boilerplate is structural, not content), and a whole-row edit of the
 * row rewrites the summary between the frame parts instead of flattening the
 * message.
 *
 * The upstream framing constants live in a source-only subpath that cannot be
 * imported from packaged node_modules, so the tags are replicated here (the
 * same reason condense.ts carries them). */

import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'

/** Open tag that starts the framed summary inside a checkpoint message. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
/** Close tag that ends the framed summary inside a checkpoint message. */
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
/**
 * Preamble above the open tag in engine-written and tab-written checkpoints.
 * (A model fold writes its own preamble; frame recognition keys on the tag.)
 */
const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

export { SUMMARY_OPEN_TAG, SUMMARY_CLOSE_TAG, CHECKPOINT_PREAMBLE }

/** The structural blocks of one framed checkpoint, split around the summary. */
export interface CheckpointFrame {
  /** The block before the summary: the preamble closing with the open tag. */
  leading: ContentBlock[]
  /** The block after the summary: the close tag. */
  trailing: ContentBlock[]
}

/**
 * Whether a message's source identifies it as a compaction checkpoint.
 * @param message - the surface message to classify.
 * @returns true for the `compact-checkpoint` source kind.
 */
export function isCompactCheckpointMessage(message: Message): boolean {
  return (message.source as { kind?: unknown }).kind === 'compact-checkpoint'
}

/**
 * Split a framed checkpoint's content around its summary. Structural only: a
 * hand-edited checkpoint whose frame no longer matches reports no frame, and
 * its row keeps the plain (restore-only) treatment.
 * @param content - the checkpoint message's content blocks.
 * @returns the leading and trailing frame blocks, or undefined when the content is not a framed checkpoint.
 */
export function checkpointFrameOf(content: readonly ContentBlock[]): CheckpointFrame | undefined {
  const leading = content[0]
  const trailing = content.at(-1)
  if (content.length < 3 || leading === undefined || trailing === undefined) return undefined
  if (leading.type !== 'text' || trailing.type !== 'text') return undefined
  if (!leading.text.trimEnd().endsWith(SUMMARY_OPEN_TAG)) return undefined
  if (trailing.text.trim() !== SUMMARY_CLOSE_TAG) return undefined
  return { leading: [leading], trailing: [trailing] }
}

/**
 * The summary payload of a framed checkpoint: the textual blocks between the
 * frame parts, joined as the row preview and the edit draft show it.
 * @param content - the checkpoint message's content blocks.
 * @returns the summary text, or undefined when the content is not a framed checkpoint.
 */
export function checkpointSummaryText(content: readonly ContentBlock[]): string | undefined {
  if (checkpointFrameOf(content) === undefined) return undefined
  return content.slice(1, -1)
    .map(block => block.type === 'text' || block.type === 'reasoning' ? block.text : '')
    .filter(text => text !== '')
    .join('\n')
}
