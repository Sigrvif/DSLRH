// fork(context-editor): which Chat rows the model no longer sees.

import type { ChatNode } from './chat-nodes.ts'

/**
 * Collect the surface seqs the loaded compaction markers shadow.
 * @param nodes - materialized Chat nodes, in any order.
 * @returns the folded seq set; empty when nothing is folded. A row's presence
 * here means the model sees only the checkpoint's summary for it — the row
 * renders dimmed with a folded tag so the reader needs no Context-tab trip to
 * tell which of their prompts are still in context.
 */
export function foldedSeqsOfNodes(nodes: readonly ChatNode[]): ReadonlySet<number> {
  const folded = new Set<number>()
  for (const node of nodes) {
    if (node.kind === 'compaction') {
      for (const seq of node.data.shadowedSeqs ?? []) folded.add(seq)
      continue
    }
    // A manual /compact folds through the command node's embedded checkpoint.
    if (node.kind === 'manual-compaction') {
      for (const seq of node.data.compaction?.shadowedSeqs ?? []) folded.add(seq)
    }
  }
  return folded
}

/**
 * Identity-stable fold-set signal: the same fold contents always produce the
 * same string, so a memo keyed on it survives unrelated store updates without
 * handing every seat a fresh set (which would defeat their memoization during
 * streaming).
 * @param nodes - materialized Chat nodes, in any order.
 * @returns the sorted folded seqs, comma-joined; empty string when nothing is folded.
 */
export function foldedSeqsKeyOfNodes(nodes: readonly ChatNode[]): string {
  return [...foldedSeqsOfNodes(nodes)].sort((left, right) => left - right).join(',')
}

/**
 * Materialize the fold set from its {@link foldedSeqsKeyOfNodes} key.
 * @param key - the sorted, comma-joined folded seqs.
 * @returns the folded seq set.
 */
export function foldedSeqsOfKey(key: string): ReadonlySet<number> {
  return new Set(key === '' ? [] : key.split(',').map(Number))
}
