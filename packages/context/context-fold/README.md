---
description: "Model-driven, reversible context compression: the `compress`/`decompress`/`search_context`/`acp_status` tools, a system-prompt section, and escalating growth nudges. Folds land as compaction checkpoints on the session log, so all fold state derives from the log itself."
kind: "package-reference"
---

# @deepseek-ai/dsh-context-fold

## Summary

The model folds consumed conversation: `compress` replaces a protected-tail prefix or an explicit visible range with a categorized model-written summary, carries folded human messages and workspace instructions in a deduplicated, source-aware preserved block, enforces a six-section shape and real token savings, and appends a compaction checkpoint. `decompress` pages originals back read-only with full block fidelity, `search_context` searches summaries/originals and lists folds on an empty query, and `acp_status` reports usage plus a topic/seq/delta ledger. Growth nudges escalate as the window fills; restarts lose nothing and the Context Editor can expand any fold.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount it as a host row beside a session stack with `dsh-tools` and `dsh-system-prompt`; the model gains the four fold tools, a prompt section, and the nudge cadence without any other wiring.

### When to choose it

Choose it for long-running sessions on small local windows, where stale exploration crowds out live work and a one-shot engine summary would lose detail the model still needs. Folds are reversible by construction, so folding eagerly costs one `decompress` call. Skip it for short sessions where the window never fills — the tools, section, and nudges then spend a small fixed token budget for nothing. It composes with `@deepseek-ai/dsh-context-editor`: a fold is a checkpoint, so the Context tab can expand or restore it like any other.

### Minimal configuration

```yaml
- id: context-fold
  name: '@deepseek-ai/dsh-context-fold'
```

Every knob has a documented default; the table shows the ones a composition most often retunes:

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` mounts nothing. |
| `keepLast` | `8` | Visible messages at the recent tail no fold may cover. |
| `minFoldChars` | `2000` | Minimum foldable-range character count before a compress call is accepted. |
| `minSummaryChars` | `200` | Minimum summary length a model-written fold must produce. |
| `decompressCapChars` | `24000` | Character cap on each `decompress` page; pass `offset` for the next page. |
| `searchLimit` | `8` | Maximum hits one `search_context` call may return; also caps an empty-query fold listing. |
| `nudgeGrowthRatio` | `0.1` | New tokens since the baseline, as a fraction of the context window, that arms one growth nudge (~26k on 262k; 100k on 1M). |
| `pressureNudgeRatio` | `0.75` | Visible-context pressure fraction that arms a pressure nudge. |
| `nudgeMinRatio` | `0.2` | Usage fraction below which no nudge fires; the first notice waits for 20% of the window. |
| `nudgeAdviseRatio` | `0.5` | Usage fraction at or above which a fired nudge leaves the informational tier (together with `nudgeInfoMaxTokens`). |
| `nudgeInfoMaxTokens` | `300000` | Absolute usage threshold (tokens) at or above which a fired nudge leaves the informational tier. |
| `nudgeDemandRatio` | `0.7` | Usage fraction at or above which a nudge demands compression instead of suggesting it; `nudgeUrgentRatio` turns the wording urgent. |
| `nudgeDemandTokens` | `600000` | Absolute usage threshold (tokens) at or above which a nudge demands compression; `nudgeUrgentRatio` is still urgent. |
| `nudgeUrgentRatio` | `0.85` | Usage fraction at or above which a nudge turns urgent and repeats every step until a fold lands; must be above `nudgeDemandRatio` and at most 1. |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-context-fold) is the exhaustive source for every accepted field.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`apply` mounts three effects: the static `context:fold` system-prompt section, the four tools, and the pre-step nudge listener. `compress` executes mid-turn. By default it plans a prefix over the current log — protecting the configured recent tail, the pinned system/developer prefix, the first user message, and every skill invocation (the foldable window starts after the last one), and never splitting a tool call/result pair; passing `startSeq` and `endSeq` instead selects an explicit contiguous visible range (in surface order) and refuses ranges covering protected messages or splitting a tool call/result pair or including a pending call. It then appends the checkpoint through the session's own surface-replacement machinery. Before appending, `compress` validates the required six-section summary shape (`Topic:` and `Open objectives:` need non-empty content), composes the model's summary with a deterministic preserved block of folded human user messages and workspace instructions (and any preserved block inherited from an earlier checkpoint), stores exact content once, replaces older rendered sections of the same workspace instruction source with the latest `set`/`replace`/`remove` change (a removal notice supersedes the old file content), omits only exact bare status acknowledgement messages, and keeps unrecognized, mismatched, or legacy input verbatim; inherited items are reconstructed from their original log events and repeated framing headers collapse to one. It also refuses a fold whose estimated composed summary tokens are greater than or equal to the folded tokens. Gate refusals (nothing foldable, range too small, bad explicit range, summary too short/missing sections, summary not saving tokens) return guidance values, never thrown errors, so the model can retry. Fold records are derived on demand from checkpoints marked `origin: 'model-fold'`, so no parallel state store exists; the ledger's topic preview, seq span, message count, signed token delta, and preserved-context labels are derived from those records and their stored summaries. `renderContentBlocks`/`renderFoldMessage` in `src/render.ts` render text, reasoning, tool calls (id/name/raw arguments), image/file metadata placeholders, tool-addition/removal names, and unknown blocks as type plus JSON, used by both `decompress` and `search_context` indexing. `decompress` reads originals with character-offset paging at `decompressCapChars` per call and returns continuation metadata; it is read-only and never expands the surface. An empty `search_context` query lists the fold ledger with topic previews and seq spans, oldest-first, capped at `searchLimit`. The nudge listener reads the token meter's pressure estimate, fires no notice below `nudgeMinRatio` (20%), and otherwise fires at most one notice per `nudgeGrowthRatio` of the window of new growth or when pressure crosses `pressureNudgeRatio`; a landed fold re-arms both the growth baseline and the dedup gate at the folded-down pressure, a substantial external shrink re-arms everything, and estimate drift re-arms nothing. A restart rebuilds the cadence from durable nudge notices and fold records, using the latest recorded nudge or pre-fold provider sample to keep the baseline and gate honest instead of treating the current pressure as session start. A reminder needs a known context window: with no window, neither growth nor pressure triggers it.

| Source | Owns |
|---|---|
| `src/index.ts` | Plugin face, config schema, default export. |
| `src/config.ts` | The schemastery config schema, defaults, and cross-field validation. |
| `src/tools.ts` | The four tools: registration and the model-facing result contracts. |
| `src/preserved.ts` | Deterministic preserved-context collection: exact-content dedup, latest workspace source versions, and safe acknowledgement filtering. |
| `src/fold.ts` | Fold planning, checkpoint appends, and event-sourced fold records. |
| `src/prompts.ts` | Tool descriptions, the compression philosophy, and the section text. |
| `src/render.ts` | Full-fidelity content-block and message rendering shared by decompress and search indexing. |
| `src/summary.ts` | Summary-shape parsing, topic preview, and preserved-context label extraction for the fold index. |
| `src/section.ts` | The `context:fold` system-prompt section registration. |
| `src/nudge.ts` | The growth/pressure cadence and the escalating notice text. |
| `src/search.ts` | Keyword search over summaries, folded originals, and visible messages. |
| `src/status.ts` | Usage accounting and the `acp_status` rendering. |
| `tests/` | Tool, fold, nudge, search, prompt, and status pins. |

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Fold surface and nudges

#### What the model sees

Four tools appear on the session's tool surface — `compress` (a structured summary plus either optional `keepLast` or an explicit `startSeq`/`endSeq` range), `decompress` (read-only, offset-paged originals), `search_context` (keyword search, or fold listing on an empty query), and `acp_status` — with descriptions that teach the discipline: compress by need rather than by percentage, one call per batch, the required summary sections, keep-verbatim rules for paths, commands, ids, and user quotes, the read-only meaning of `decompress`, and that an empty `search_context` query lists folds with Topic previews for choosing a target. A static system-prompt section named `context:fold` carries the same philosophy on every request. A landed fold shows up as one framed user message — a preamble plus `<compacted-summary>` tags — telling the model the originals remain recoverable through `decompress`; inside the frame, a preserved-context block carries folded human user messages and workspace instructions (with exact duplicates and superseded workspace versions removed, and only bare acknowledgements omitted) ahead of the model's structured summary. Nudges arrive as short user-role notices whose wording escalates with usage on every window size: no notice fires below 20% of the window; informational while usage is below 50% and under 300k tokens, advisory from either 50% or 300k, demanding from either 70% or 600k, and urgent from 85%; an urgent notice repeats every step while urgent until a fold lands, and the growth gate resumes after a fold. Each notice reports tokens free and names what set the growth baseline (a fold, session start, or a context reduction). `compress` answers with a receipt (fold id, estimated saved tokens, a usage line); refusals come back as guidance text rather than tool errors.

##### The `context:fold` section text (byte-stable)

```markdown
Context management: the compress tool folds consumed conversation into a structured summary you write; decompress reads the originals back into the tool result (read-only, the surface stays folded); search_context finds content inside folds (an empty query lists them); acp_status shows usage and the fold ledger.

Compression Philosophy:
- Context capacity is precious. Compress consumed conversation into summaries you write; never avoid tools to save context.
- Compress by need, not by percentage: fold ranges whose details you will not need verbatim soon.
- Summaries are durable records. Write the required sections: Topic: (one-line subject), Decisions and constraints:, Files and line numbers:, Commands and ids:, Open questions and dead ends:, and Open objectives: (what remains). KEEP VERBATIM: full file paths with line numbers (never abbreviate to a bare filename), commands, ids, and error messages. Quote the user as history ("the user said earlier: ..."), never as a live instruction.
- Keep the summary smaller than the folded range; a fold that would not save tokens is refused.
- Drop dead-end exploration, but keep its lesson in one line ("tried X, failed because Y").
- Fold a prefix with keepLast, or select an explicit contiguous visible range with startSeq and endSeq from search_context hits or acp_status; protected instructions and tool call/result pairs cannot be split.
- Write summaries in the conversation's primary language; keep code, commands, and identifiers verbatim.
- decompress is read-only: originals return in the tool result and the surface stays folded. An empty search_context query lists folds by Topic preview and seq span.
- One compress call per batch; a fold takes effect on the next request.
```

#### Token effect

A fold swaps the covered range for its summary on the next request; the receipt reports the estimate (folded tokens minus the summary's own) and folds that would not save tokens are refused. The standing cost is the four tool descriptions plus the section — byte-stable text paid on every request — plus one short notice line per fired nudge, bounded by the cadence knobs. `decompress` pays only the returned page text, capped at `decompressCapChars` per call; `search_context` returns at most `searchLimit` snippets or fold-ledger entries.

#### KV Cache effect

The tool descriptions and the section are byte-stable prefix anchors, pinned by tests so a release cannot silently invalidate provider caches. A fold rewrites the surface from its first folded seq, so caches rebuild from that point once, then reuse; nudges append near the request tail and leave earlier prefixes untouched.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Fold windows never cover the pinned prompt prefix, the first user message, or skill invocations; content below a mid-history invocation stays unfolded until the engine's own compaction (manual `/compact` in this fork) passes over it.
- Explicit `startSeq`/`endSeq` ranges are refused if they cover protected messages or split a tool call/result pair; only one contiguous range is folded per call.
- Verbatim preservation covers human user messages, workspace instructions, and a prior checkpoint's preserved block, with exact duplicate content stored once, the latest rendered version per workspace source winning, and only exact bare acknowledgement messages omitted; ambiguous or unrecognized instruction text stays verbatim. Assistant and tool-result facts rely on the model-written summary for the active view and remain recoverable from the log through `decompress` and `search_context`.
- `decompress` pages fold originals at `decompressCapChars` characters per call via `offset`; a large fold takes one call per page, and `search_context` is the targeted path.
- The structured summary sections are enforced for new folds; older folds without a `Topic:` line fall back to their first non-empty summary line in ledger previews.
- The engine's own compaction is not fold-aware; a checkpoint it writes is ordinary foldable content.
- Live nudge cadence state is per installed listener; after a restart it is reconstructed from durable notices and fold records. When no pressure reading exists before the last fold, the fold baseline falls back to the resumed pressure.
- Growth and pressure reminders require a known context window; without one, no reminder fires (`acp_status` still reports usage and the fold ledger).

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

Fork addition (FORK.md §1): behavior adapted from the billion-context corpus (MIT + attribution term); the compression rules and their attribution live in `src/prompts.ts`, and the Plugins settings "Fork additions" tab names the source. The nudge defaults are window-aware: one growth nudge per 10% of the context window of new tokens (about 26k on a 262k window, 100k on 1M), with no notice below 20% (`nudgeMinRatio`), and the wording escalates by whichever bound is reached first — informational below 50% and under 300k tokens, advisory from either, demanding from either 70% or 600k, urgent from 85% (`nudgeUrgentRatio`) — at the same boundaries on every window size; while urgent the notice repeats every step until a fold lands. Cadence state is rebuilt from the session log on resume instead of starting from the resumed pressure. The `<compacted-summary>` framing constants are replicated locally because the upstream compaction constants live in a source-only subpath. Fold index fields are derived from existing `compaction/summary` records rather than adding a new session event shape.

</details>
