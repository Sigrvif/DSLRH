/** Durable records of the Context Editor's two storage tables. */

import { z } from 'zod'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** One outbound model request as dispatched, captured for the Requests pane. */
export interface CapturedRequest {
  /** Per-session monotonic request number (display and ordering). */
  seq: number
  /** ISO-8601 capture time. */
  time: string
  /** Auxiliary classification; ordinary conversation requests leave it unset. */
  purpose?: 'compaction' | 'session-title' | 'translation' | 'auto-review'
  /** Resolved provider route. */
  provider: string
  /** Requested model identity. */
  model: string
  /** Call configuration as dispatched (after Context Editor overrides). */
  config: { [key: string]: JsonValue }
  /** Tool schemas as dispatched (JSON snapshot of the schemas). */
  tools?: JsonValue[]
  /** Final message list as dispatched (JSON snapshot). */
  messages: JsonValue[]
  /** Stream outcome. */
  status: 'dispatched' | 'error' | 'aborted'
  /** Error message when `status` is `'error'`. */
  error?: string
}

/** Session-scoped tool/parameter overrides applied at request finalization. */
export interface OverridesRecord {
  /** Tool names removed from the request's tool list. */
  removedTools: string[]
  /** Replacement schema fragments by exact tool name (renames are refused upstream of storage). */
  toolEdits: { [key: string]: JsonValue }
  /** Whitelisted parameter overrides merged into every agent-loop request. */
  params: { temperature?: number; maxTokens?: number; stop?: string[] }
}

/**
 * Storage schema of one captured request. Deliberately loose: the durable
 * payload is the JSON-lossless request snapshot, and the wire boundary re-types it.
 */
export const capturedRequestSchema = z.object({
  seq: z.number(),
  time: z.string(),
  purpose: z.enum(['compaction', 'session-title']).optional(),
  provider: z.string(),
  model: z.string(),
  config: z.record(z.string(), z.unknown()),
  tools: z.array(z.custom<JsonValue>()).optional(),
  messages: z.array(z.custom<JsonValue>()),
  status: z.enum(['dispatched', 'error', 'aborted']),
  error: z.string().optional(),
})

/** Storage schema of one session's stored tool/parameter overrides. */
export const overridesRecordSchema = z.object({
  removedTools: z.array(z.string()),
  toolEdits: z.record(z.string(), z.custom<JsonValue>()),
  params: z.record(z.string(), z.union([z.number(), z.array(z.string())])),
})

/** One model-visible row of the effective context projection. */
export interface ContextRow {
  /** Log sequence of the event whose message this row shows (replacement events show their own seq). */
  seq: number
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  /** Concatenated text of text/reasoning blocks. */
  text: string
  /** Full content blocks as stored (JSON snapshot). */
  blocks: JsonValue[]
  /** True when this replacement is excluded from model input. */
  excluded: boolean
  /** True when this row is a compaction checkpoint: `text` is the framed summary alone, and editing rewraps it in the frame. */
  checkpoint?: boolean
  /** Source sequences of an edited replacement's original event(s). */
  editedFrom?: number[]
  /** Source sequences an excluded replacement shadows. */
  excludes?: number[]
  /** Concatenated text the exclusion shadows, so the stub can show what it removed. */
  excludesText?: string
  // fork(context-editor): folds stay readable. `folded` marks a row the
  // following checkpoint shadows (display-only, outside the token total);
  // `refoldFrom` marks a restored row via the checkpoint it undid;
  // `inserted` marks a fabricated entry (its Restore reverts the insert).
  /** True when this row shows a folded original shadowed by the checkpoint row that follows it. */
  folded?: boolean
  /** Seq of the compaction checkpoint this row was restored from; re-folding puts that checkpoint back over this row's group. */
  refoldFrom?: number
  /** True when this row is a fabricated entry; Restore reverts the whole insert. */
  inserted?: boolean
  estimateTokens: number
}

// fork(context-editor): one fabricated entry the Context tab inserts after an
// existing row (see insert.ts for the surface mechanics).
/** An entry to insert: role, text, and — for `tool` — the synthetic call fields. */
export interface InsertEntry {
  role: 'user' | 'assistant' | 'tool'
  /** The entry's text; for `tool`, the fabricated RESULT text. */
  text: string
  /** Tool-pair fields: the inserted assistant carries one tool-call block with
   * a fresh call id, immediately followed by this result. */
  tool?: { name: string; arguments: string; isError: boolean }
}

/** The effective next-request view for one session. */
export interface ContextPreview {
  sessionId: string
  rows: ContextRow[]
  totalTokens: number
  /** Latest request/header config as stored. */
  config: { [key: string]: JsonValue }
  /** Latest request/header tool schemas, when any were sent. */
  tools?: JsonValue[]
}

/**
 * Result of one context-edit remote: the effective preview plus the session's
 * queued-edit state. An edit made while the session's turn was open is queued
 * for the next request boundary instead of failing, and reports here.
 */
export interface EditPreview {
  preview: ContextPreview
  /** Edits waiting for the open turn to close (this edit included, when deferred). */
  pending: number
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'context-editor/session-not-found': { sessionId: string }
    'context-editor/request-not-found': { sessionId: string; seq: number }
    'context-editor/bad-range': { sessionId?: string; startSeq?: number; endSeq?: number; blockIndex?: number }
    'context-editor/busy': { sessionId: string }
    'context-editor/requires-branch': { sessionId: string; boundarySeq: number }
    'context-editor/rename': { name: string }
    'context-editor/bad-param': { field: string }
  }
}
