/** The adapted billion-context corpus and the fold system-prompt section. */
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACP_STATUS_DESCRIPTION,
  COMPRESS_PHILOSOPHY,
  DECOMPRESS_DESCRIPTION,
  FOLD_SECTION,
  SEARCH_CONTEXT_DESCRIPTION,
} from '../src/prompts.ts'
import { registerFoldSection } from '../src/section.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

describe('prompt corpus', () => {
  it('keeps the carry-forward and verbatim-preservation clauses', () => {
    expect(COMPRESS_PHILOSOPHY).toContain('Open objectives:')
    expect(COMPRESS_PHILOSOPHY).toContain('never abbreviate to a bare filename')
    expect(COMPRESS_PHILOSOPHY).toContain('never as a live instruction')
    expect(COMPRESS_PHILOSOPHY).toContain('primary language')
    expect(COMPRESS_PHILOSOPHY).toContain('One compress call per batch')
    expect(COMPRESS_PHILOSOPHY).toContain('startSeq and endSeq')
    expect(COMPRESS_PHILOSOPHY).toContain('read-only')
  })

  it('teaches the structured summary sections and the fold listing/range features', () => {
    for (const label of [
      'Topic:',
      'Decisions and constraints:',
      'Files and line numbers:',
      'Commands and ids:',
      'Open questions and dead ends:',
      'Open objectives:',
    ]) {
      expect(FOLD_SECTION).toContain(label)
    }
    expect(SEARCH_CONTEXT_DESCRIPTION).toContain('empty query')
    expect(SEARCH_CONTEXT_DESCRIPTION).toContain('Topic previews')
    expect(DECOMPRESS_DESCRIPTION).toContain('offset')
    expect(DECOMPRESS_DESCRIPTION).toContain('read-only')
  })

  it('the fold section names the tools and embeds the philosophy', () => {
    for (const tool of ['compress', 'decompress', 'search_context', 'acp_status']) {
      expect(FOLD_SECTION).toContain(tool)
    }
    expect(FOLD_SECTION).toContain(COMPRESS_PHILOSOPHY)
  })

  it('pins the read-side descriptions byte-stable (cache anchors)', () => {
    expect(DECOMPRESS_DESCRIPTION).toMatchInlineSnapshot(
      '"Read the original messages behind a fold back from the log. This is read-only: the originals return as this tool result and the conversation surface stays folded. Pass the fold id shown by acp_status or a compress receipt (or omit it for the newest fold). Reads are paged by a character cap; pass offset from the previous result to continue. Originals include tool calls (id, name, raw arguments), reasoning, tool-result identity, and attachment placeholders. Use search_context for targeted retrieval instead of reading everything."',
    )
    expect(SEARCH_CONTEXT_DESCRIPTION).toMatchInlineSnapshot(
      '"Keyword-search the conversation: fold summaries, the original messages inside folds (including tool-call names and arguments), and the visible messages. Use it to recover details you remember but no longer see - file paths, ids, decisions, codewords. Results name folds ([fold id]) or visible messages ([message seq N]) with snippets; for a non-empty query, call decompress with a fold id to read originals back. Call with an empty query to list the fold ledger with Topic previews and seq spans so you can choose a fold to decompress."',
    )
    expect(ACP_STATUS_DESCRIPTION).toMatchInlineSnapshot(
      '"Show context usage: current pressure against the window, the fold ledger (topic, seq span, message count, token delta, checkpoint seq, preserved-context labels), and what to do next. Call this before compressing to see the state, to get fold seqs for a range, and whenever context feels tight."',
    )
  })
})

describe('registerFoldSection', () => {
  it('registers into the system prompt and disposes cleanly', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SystemPrompt)
    const dispose = registerFoldSection(ctx)
    expect(() => registerFoldSection(ctx)).toThrow(/already/i)
    dispose()
    const reDispose = registerFoldSection(ctx)
    expect(typeof reDispose).toBe('function')
    reDispose()
  })
})
