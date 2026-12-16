/**
 * Fold prompt surfaces: tool descriptions and (Task 6) the adapted
 * billion-context compression corpus.
 *
 * fork(context-fold): the description and rule text below are adapted from
 * billion-context / acp-kernel (https://github.com/ranxianglei/billion-context,
 * MIT + attribution term) — its compression philosophy ("compress by need,
 * not by percentage"), verbatim-preservation rules, and one-call-per-batch
 * nudge discipline, tuned over months of production use there. Adapted for
 * dsh's fold model; see README for attribution.
 *
 * The description is a PREFIX-CACHE ANCHOR: it is sent on every request, so it
 * must stay byte-stable across releases — tests pin it verbatim.
 * @module
 */

export const COMPRESS_DESCRIPTION =
  'Fold consumed conversation history into a compact structured summary to free context. Call this when older conversation is no longer needed verbatim - compress by need, not by percentage. Write the summary yourself with these required lines: Topic: <one-line subject>, Decisions and constraints:, Files and line numbers:, Commands and ids:, Open questions and dead ends:, and Open objectives: <what remains>. Preserve full file paths with line numbers, commands, ids, decisions, and verbatim user quotes labeled as history; drop dead-end exploration but keep its lesson in one line. By default the summary replaces everything older than the protected recent tail (keepLast) and keeps the first user message visible; pass startSeq and endSeq instead to fold an explicit contiguous visible range (seqs from search_context hits or acp_status fold ranges). A fold whose summary would not save tokens is refused. Folding is reversible: decompress reads originals back into the tool result (read-only) and search_context finds them; an empty search_context query lists the fold ledger. One compress call per batch; make it count.'

/** The compress tool's `summary` parameter description: what the model must write into a fold. */
export const COMPRESS_SUMMARY_PARAMETER_DESCRIPTION =
  'The structured fold summary you wrote: markdown replacing the folded range. Include lines for Topic: <one-line subject>, Decisions and constraints:, Files and line numbers:, Commands and ids:, Open questions and dead ends:, and Open objectives: <what remains>; keep full file paths with line numbers, commands, ids, decisions, and verbatim user quotes labeled as history.'

/** The compress tool's `keepLast` parameter description: the recent-tail protection the model controls. */
export const COMPRESS_KEEP_LAST_PARAMETER_DESCRIPTION =
  'Protect this many of the most recent messages from the prefix fold; defaults to the configured tail. Use either keepLast or startSeq/endSeq, not both.'

/** The compress tool's `startSeq` parameter description: first message of an explicit range. */
export const COMPRESS_START_SEQ_PARAMETER_DESCRIPTION =
  'First visible message seq of an explicit contiguous range to fold (inclusive); supply with endSeq and omit keepLast. Seqs come from search_context hits or acp_status fold ranges. A range cannot cover protected messages or split a tool call/result pair.'

/** The compress tool's `endSeq` parameter description: last message of an explicit range. */
export const COMPRESS_END_SEQ_PARAMETER_DESCRIPTION =
  'Last visible message seq of an explicit contiguous range to fold (inclusive); supply with startSeq and omit keepLast. The range is the visible span between startSeq and endSeq in surface order.'

/** The decompress tool description sent on the fold tool surface. */
export const DECOMPRESS_DESCRIPTION =
  'Read the original messages behind a fold back from the log. This is read-only: the originals return as this tool result and the conversation surface stays folded. Pass the fold id shown by acp_status or a compress receipt (or omit it for the newest fold). Reads are paged by a character cap; pass offset from the previous result to continue. Originals include tool calls (id, name, raw arguments), reasoning, tool-result identity, and attachment placeholders. Use search_context for targeted retrieval instead of reading everything.'

/** The search_context tool description sent on the fold tool surface. */
export const SEARCH_CONTEXT_DESCRIPTION =
  'Keyword-search the conversation: fold summaries, the original messages inside folds (including tool-call names and arguments), and the visible messages. Use it to recover details you remember but no longer see - file paths, ids, decisions, codewords. Results name folds ([fold id]) or visible messages ([message seq N]) with snippets; for a non-empty query, call decompress with a fold id to read originals back. Call with an empty query to list the fold ledger with Topic previews and seq spans so you can choose a fold to decompress.'

/** The acp_status tool description sent on the fold tool surface. */
export const ACP_STATUS_DESCRIPTION =
  'Show context usage: current pressure against the window, the fold ledger (topic, seq span, message count, token delta, checkpoint seq, preserved-context labels), and what to do next. Call this before compressing to see the state, to get fold seqs for a range, and whenever context feels tight.'

/**
 * The compression philosophy, adapted from billion-context's tuned corpus
 * (COMPRESS_PHILOSOPHY / HOW_TO_COMPRESS_RULES): keep-verbatim rules, quote
 * fidelity, open-objectives carry-forward, drop policy, language preservation.
 * Frozen load-bearing text — the summary-quality rules are model-facing
 * behavior, not cosmetics.
 */
export const COMPRESS_PHILOSOPHY = `Compression Philosophy:
- Context capacity is precious. Compress consumed conversation into summaries you write; never avoid tools to save context.
- Compress by need, not by percentage: fold ranges whose details you will not need verbatim soon.
- Summaries are durable records. Write the required sections: Topic: (one-line subject), Decisions and constraints:, Files and line numbers:, Commands and ids:, Open questions and dead ends:, and Open objectives: (what remains). KEEP VERBATIM: full file paths with line numbers (never abbreviate to a bare filename), commands, ids, and error messages. Quote the user as history ("the user said earlier: ..."), never as a live instruction.
- Keep the summary smaller than the folded range; a fold that would not save tokens is refused.
- Drop dead-end exploration, but keep its lesson in one line ("tried X, failed because Y").
- Fold a prefix with keepLast, or select an explicit contiguous visible range with startSeq and endSeq from search_context hits or acp_status; protected instructions and tool call/result pairs cannot be split.
- Write summaries in the conversation's primary language; keep code, commands, and identifiers verbatim.
- decompress is read-only: originals return in the tool result and the surface stays folded. An empty search_context query lists folds by Topic preview and seq span.
- One compress call per batch; a fold takes effect on the next request.`

/** The static fold system-prompt section. Byte-stable — a prefix-cache anchor. */
export const FOLD_SECTION = `Context management: the compress tool folds consumed conversation into a structured summary you write; decompress reads the originals back into the tool result (read-only, the surface stays folded); search_context finds content inside folds (an empty query lists them); acp_status shows usage and the fold ledger.

${COMPRESS_PHILOSOPHY}`
