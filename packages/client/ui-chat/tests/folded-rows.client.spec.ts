// fork(context-editor): the fold-set helper behind the chat's folded-row marking.
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { foldedSeqsKeyOfNodes, foldedSeqsOfKey, foldedSeqsOfNodes } from '../src/client/contract/folded-rows.ts'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'

/** A minimal marker node; the helper reads only `kind` and the marker's `data`. */
function marker(kind: 'compaction' | 'manual-compaction', shadowedSeqs: readonly number[]): ChatNode {
  const data = kind === 'compaction'
    ? { shadowedSeqs }
    : { compaction: { shadowedSeqs } }
  return {
    key: `key-${kind}-${shadowedSeqs.join('-')}`,
    id: 'marker',
    target: 'chat',
    kind,
    seq: 9,
    data,
    anchorSeq: 9,
    location: { kind: 'session' },
    visibility: 'visible',
  } as never
}

/** An unrelated row the helper must ignore. */
function row(kind: 'user', seq: number): ChatNode {
  return {
    key: `key-${kind}-${String(seq)}`,
    id: `m-${String(seq)}`,
    target: 'chat',
    kind,
    seq,
    data: { content: [] },
    anchorSeq: seq,
    location: { kind: 'session' },
    visibility: 'visible',
  } as never
}

describe('foldedSeqsOfNodes', () => {
  it('collects the shadowed seqs of automatic and manual compaction markers', () => {
    const folded = foldedSeqsOfNodes([
      row('user', 1),
      marker('compaction', [3, 4]),
      marker('manual-compaction', [7, 8]),
      row('user', 5),
    ])
    expect([...folded].sort((left, right) => left - right)).toEqual([3, 4, 7, 8])
  })

  it('returns an empty set for a transcript without markers, and tolerates marker data without seqs', () => {
    expect(foldedSeqsOfNodes([row('user', 1), row('user', 2)])).toEqual(new Set())
    expect(foldedSeqsOfNodes([])).toEqual(new Set())
    const bare = marker('compaction', [])
    const withoutSeqs = {
      ...bare,
      data: { shadowedSeqs: undefined },
    } as never
    expect(foldedSeqsOfNodes([withoutSeqs])).toEqual(new Set())
  })

  it('keys the fold set identity-stably regardless of node order', () => {
    expect(foldedSeqsKeyOfNodes([marker('compaction', [3, 4]), marker('manual-compaction', [7])])).toBe('3,4,7')
    expect(foldedSeqsKeyOfNodes([marker('manual-compaction', [7]), marker('compaction', [4, 3])])).toBe('3,4,7')
    expect(foldedSeqsKeyOfNodes([])).toBe('')
    expect([...foldedSeqsOfKey('3,4,7')]).toEqual([3, 4, 7])
    expect(foldedSeqsOfKey('')).toEqual(new Set())
  })
})
