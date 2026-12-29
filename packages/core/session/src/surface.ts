/**
 * Surface layer on top of the session event log: an ordered view of events
 * that produce LLM messages. The append-only log remains the source of truth.
 *
 * Browser-safe: web clients consume this subpath export, so it must stay free
 * of `node:` imports (they break the vite bundle).
 *
 * @module @deepseek-ai/dsh-session/surface
 */

import type { Message, ToolSchema } from '@deepseek-ai/dsh-llm'
// fork(max-tokens): freeze the derived assistant usage projection.
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { SessionLogOffset, SessionSeq } from './types.ts'
import { KNOWN_SESSION_EVENT_TYPES, MESSAGE_PROJECTION_EVENT_TYPES } from './known-event-types.ts'
import type {
  SessionEvent,
  SessionEventType,
  SessionSeqCursor,
  SurfaceEvent,
  SurfaceOp,
} from './types.ts'

/** Readonly history immediately before a message-projection event. */
export interface SessionMessageProjectionContext {
  /** Current message-producing event sequences in model-visible order. */
  nodes: readonly SessionSeq[]
  /** Contiguous event window; entries at or beyond the candidate seq are not committed inputs. */
  events: readonly SessionEvent[]
  /** Absolute sequence of the window's first event. */
  baseSeq: SessionLogOffset
  /** Previously projected messages keyed by their original event sequences. */
  messages: ReadonlyMap<SessionSeq, Message>
}

/** Pure interpretation of one plugin-owned event that changes existing message content. */
export interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
  /** Event interpreted by this definition; declare it with `@messageProjection` in SessionEventMap. */
  type: T
  /**
   * Validate the complete durable decision before returning any updates. Preserve
   * message identities and publish immutable copies without mutating the input.
   * @param event - candidate event, not yet applied to the supplied history.
   * @param context - history preceding this decision.
   * @returns changed current messages keyed by their original sequences.
   * @throws when the durable decision cannot be applied to this history.
   */
  project(event: SessionEvent<T>, context: SessionMessageProjectionContext): ReadonlyMap<SessionSeq, Message>
}

/** Runtime counterpart of the message-producing event union. */
const SURFACE_EVENT_TYPES = new Set<string>([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Whether an event type can join the model-visible surface.
 * @param type - event type to test.
 * @returns true for one of the message-producing event types.
 */
export function isSurfaceEligibleType(type: string): boolean {
  return SURFACE_EVENT_TYPES.has(type)
}

/**
 * Narrow an event to a surface-eligible event carrying its required marker.
 * @param event - event to test.
 * @returns true when both the type and marker identify a surface event.
 */
export function isSurfaceEvent(event: SessionEvent): event is SurfaceEvent {
  if (!SURFACE_EVENT_TYPES.has(event.type)) return false
  const candidate: { surfaceOp?: unknown } = event
  return candidate.surfaceOp !== undefined
}

/**
 * Narrow an event to an append-origin surface event: one that entered the
 * surface at its own log position and was never itself a replacement copy.
 *
 * The model-visible surface deliberately shadows replaced ranges, so it is the
 * wrong source for a human transcript — a landed replacement would erase
 * conversation the user already saw. Append-origin events are that transcript's
 * durable source material; replacement copies stay model-only.
 * @param event - event to test.
 * @returns true when the event appended to the surface tail.
 */
export function isAppendSurfaceEvent(
  event: SessionEvent,
): event is SurfaceEvent & { surfaceOp: 'append' } {
  return isSurfaceEvent(event) && event.surfaceOp === 'append'
}

/**
 * Narrow an event to a surface replacement: a node that shadowed an existing
 * surface range instead of appending to the tail. The counterpart of
 * {@link isAppendSurfaceEvent} over the two {@link SurfaceOp} variants.
 * @param event - event to test.
 * @returns true when the event replaced a surface range.
 */
export function isReplacementSurfaceEvent(
  event: SessionEvent,
): event is SurfaceEvent & { surfaceOp: Extract<SurfaceOp, { op: 'replace' }> } {
  return isSurfaceEvent(event) && event.surfaceOp !== 'append'
}

/**
 * Project a single event into the LLM message it derives to, or null when it
 * produces none — a non-surface event (attempt, boundary, log-only record) or an
 * empty-content system, developer, or assistant message. A caller
 * reconstructing model input supplies the same prefix's `projectedMessages`
 * from {@link foldSurface}; without that map this function reads original
 * event content. Session instance methods apply the live projection. Messages
 * are immutable and unchanged content retains its durable identity.
 * @param event - the event to project.
 * @param projectedMessages - message projections from the same log prefix's surface fold.
 * @returns the derived message, or null when the event produces none.
 */
/** fork(context-editor): structural block shape for the exclusion marker check. */
type ContentBlockLike = { readonly type?: string; readonly text?: string }

/**
 * Project a single event into the LLM message it derives to, or null when it
 * produces none — a non-surface event, an empty-content system, developer, or
 * assistant message, or a context-edit replacement emptied by exclusion
 * (fork(context-editor): the exclusion marker check below). A caller
 * reconstructing model input supplies the same prefix's `projectedMessages`
 * from {@link foldSurface}; without that map this function reads original
 * event content. Messages are immutable and unchanged content retains its
 * durable identity.
 * @param event - the event to project.
 * @param projectedMessages - message projections from the same log prefix's surface fold.
 * @returns the derived message, or null when the event produces none.
 */
export function deriveEventMessage(
  event: SessionEvent,
  projectedMessages?: ReadonlyMap<SessionSeq, Message>,
): Message | null {
  const projected = projectedMessages?.get(event.seq)
  // fork(max-tokens): projections keep the durable event's usage.
  if (projected !== undefined) return withAssistantUsage(event, projected)
  // fork(context-editor): an excluded replacement carries nothing and derives to
  // nothing — the same outcome empty assistant steps already have. The marker is
  // written by the Context Editor's excludeRange (event data, not message source,
  // because assistant/tool sources are role-constrained).
  const contextEditMarker = (event.data as { contextEdit?: { mode?: string } }).contextEdit
  if (contextEditMarker?.mode === 'excluded') {
    const candidate = event.type === 'user/message'
      ? event.data as { content?: readonly (ContentBlockLike | null)[] }
      : (event.data as { message?: { content?: readonly (ContentBlockLike | null)[] } }).message
    const content = candidate?.content
    const empty = content === undefined || content.length === 0
      || content.every(block => typeof block === 'object' && block !== null
        && (block as { type?: string }).type === 'text' && (block as { text?: string }).text === '')
    if (empty) return null
  }
  // Intentionally non-exhaustive: only message-producing events derive
  // history; turn/step boundaries, failed attempts, and errors are trace/replay
  // data.
  switch (event.type) {
    // Ordinary prompts and injected context retain producer-owned framing.
    // See Derived history in packages/core/session/README.md.
    case 'user/message': {
      return event.data
    }
    // Empty system and developer nodes retain their surface positions without
    // adding wire messages. An empty assistant event hosts a max-tokens step's
    // usage and must not inject a content-less turn into the provider transcript.
    case 'system/message':
    case 'developer/message': {
      if (event.data.message.content.length === 0) return null
      return event.data.message
    }
    case 'assistant/message': {
      // fork(max-tokens): derived assistant history carries the event's usage.
      if (event.data.message.content.length === 0) return null
      return withAssistantUsage(event, event.data.message)
    }
    case 'tool/result': {
      return event.data.message
    }
    default:
      // A non-surface event (boundary, attempt, log-only record) projects to
      // no message. Merge-extensible union: no assertNever here.
      return null
  }
}

// fork(max-tokens): carry the durable assistant event's usage onto derived
// history so adapters can anchor context budgets to provider-reported usage.
// The logged event message stays untouched; derived history gets a frozen copy.
function withAssistantUsage(event: SessionEvent, message: Message): Message {
  if (event.type !== 'assistant/message' || event.data.usage === undefined) return message
  if (message.role !== 'assistant' || message.usage !== undefined) return message
  return deepFreeze({ ...message, usage: event.data.usage })
}

/** Whether a payload field is a JSON object rather than an array or scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reject noncanonical request-header fields, developer roles/content, and contradictory tool failure metadata.
 * This does not validate complete event payloads or embedded provider streams.
 * @param event - event whose locally related payload fields are inspected.
 * @param subject - event location to include in validation errors.
 * @throws when request-header fields, developer roles/content, or tool failure metadata are invalid.
 */
export function validateSessionEventData(
  event: Pick<SessionEvent, 'type' | 'data'>,
  subject: string,
): void {
  const data: unknown = event.data
  if (SURFACE_EVENT_TYPES.has(event.type) && isRecord(data)) {
    const message = event.type === 'user/message' ? data : data['message']
    if (isRecord(message)) {
      if ((event.type === 'developer/message') !== (message['role'] === 'developer')) {
        throw new Error(`${subject} developer/message and developer role must occur together`)
      }
      if (message['role'] !== 'developer' && Array.isArray(message['content'])
        && message['content'].some((block: unknown) => isRecord(block)
          && (block['type'] === 'tool-addition' || block['type'] === 'tool-removal'))) {
        throw new Error(`${subject} tool-change blocks require developer role`)
      }
      if (event.type === 'developer/message' && Array.isArray(message['content'])) {
        let hasAdditions = false
        for (const block of message['content']) {
          if (!isRecord(block) || (block['type'] !== 'tool-addition' && block['type'] !== 'tool-removal')) continue
          if (typeof block['toolName'] !== 'string' || block['toolName'].length === 0) {
            throw new Error(`${subject} ${block['type']} requires a nonempty toolName`)
          }
          if (block['type'] === 'tool-addition') {
            hasAdditions = true
            if (Object.hasOwn(block, 'tool')) throw new Error(`${subject} tool-addition must omit inline tool definitions`)
          }
        }
        if (hasAdditions ? !isEventSeq(data['headerSeq']) : Object.hasOwn(data, 'headerSeq')) {
          throw new Error(`${subject} requires headerSeq exactly when tool additions are present`)
        }
      }
    }
  }
  if (event.type === 'request/header') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
    const header = data['header']
    if (!isRecord(header)) throw new Error(`${subject} header must be an object`)
    if (Object.hasOwn(header, 'system')) throw new Error(`${subject} must omit header.system; use system/message`)
    if (Array.isArray(header['tools']) && header['tools'].length === 0) {
      throw new Error(`${subject} must omit empty tools`)
    }
    const defaults = header['adapterDefaults']
    if (isRecord(defaults) && Object.keys(defaults).length === 0) {
      throw new Error(`${subject} must omit empty adapterDefaults`)
    }
  } else if (event.type === 'tool/result') {
    if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
    if (data['error'] === undefined) return
    const message = data['message']
    if (!isRecord(message) || message['isError'] !== true) {
      throw new Error(`${subject} error requires message.isError === true`)
    }
  }
}

/** One replacement operation observed while folding a session surface. */
export interface SurfaceFoldReplacement {
  /** Seq of the event that replaced the prior surface range. */
  seq: SessionSeq
  /** Declared inclusive start seq of the replaced surface range. */
  start: SessionSeq
  /** Declared inclusive end seq of the replaced surface range. */
  end: SessionSeq
  /** Actual surface entries removed by the operation, in surface order. */
  shadowedSeqs: SessionSeq[]
}

/** Complete result of replaying the surface operations in a session log. */
export interface SurfaceFoldResult {
  /** Current surface event sequences in model-visible order. */
  nodes: SessionSeq[]
  /** Replacement operations in event order. */
  replacements: SurfaceFoldReplacement[]
  /** Immutable projected messages, keyed by their original event sequences. */
  projectedMessages: ReadonlyMap<SessionSeq, Message>
}

/** Readonly live projection of the message-producing session events. */
export interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
  /** Monotonic count of committed positional replacements. */
  readonly replaceGeneration: number
  /** Monotonic count of committed replacements and plugin-owned message changes. */
  readonly contentGeneration: number
}

/** Mutable state shared by complete and incremental folds. */
interface SurfaceFoldState {
  nodes: SessionSeq[]
  replaceGeneration: number
  contentGeneration: number
  projectedMessages: Map<SessionSeq, Message>
  projections: Set<SessionMessageProjection>
}

/** A validated replacement transition that has not mutated fold state yet. */
interface SurfaceReplacePlan extends SurfaceFoldReplacement {
  kind: 'replace'
  startIdx: number
  endIdx: number
}

/** One validated surface transition that has not mutated fold state yet. */
type SurfacePlan =
  | { kind: 'append'; seq: SessionSeq }
  | SurfaceReplacePlan
  | { kind: 'project'; projection: SessionMessageProjection; messages: ReadonlyMap<SessionSeq, Message> }

/** Create an empty surface fold state. */
function createFoldState(): SurfaceFoldState {
  return { nodes: [], replaceGeneration: 0, contentGeneration: 0, projectedMessages: new Map(), projections: new Set() }
}

/** Whether a runtime value is a non-negative safe event sequence. */
function isEventSeq(value: unknown): value is SessionSeq {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && !Object.is(value, -0)
}

/** Whether a runtime value is the exact positional-replacement shape. */
function isReplaceOp(value: object): value is Extract<SurfaceOp, { op: 'replace' }> {
  const op = value as Record<string, unknown>
  return Object.keys(op).length === 3
    && Object.hasOwn(op, 'op')
    && Object.hasOwn(op, 'startSeq')
    && Object.hasOwn(op, 'endSeq')
    && op['op'] === 'replace'
    && isEventSeq(op['startSeq'])
    && isEventSeq(op['endSeq'])
}

/** Validate event-local surface eligibility and return its operation. */
function surfaceOpOf(event: SessionEvent): SurfaceOp | undefined {
  const raw: { surfaceOp?: unknown; sourceEventSeqs?: unknown } = event
  if (!isSurfaceEligibleType(event.type)) {
    // Unknown ignorable records retain opaque metadata without affecting history.
    if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable === true) return
    if (raw.surfaceOp !== undefined) {
      throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry surfaceOp`)
    }
    if (raw.sourceEventSeqs !== undefined) {
      throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry sourceEventSeqs`)
    }
    return
  }
  const op = raw.surfaceOp
  if (op === undefined) {
    throw new Error(`session event "${event.type}" is surface-eligible and requires a surfaceOp marker`)
  }
  if (op === 'append') return op
  if (op === null || typeof op !== 'object' || Array.isArray(op)) {
    throw new Error(`session event "${event.type}" carries an invalid surfaceOp`)
  }
  if (!isReplaceOp(op)) {
    throw new Error(`session event "${event.type}" carries an invalid replace surfaceOp`)
  }
  return op
}

/** Validate cited source-event seqs against prior log entries and the replacement range. */
function assertSourceEventReferences(
  event: SessionEvent,
  shadowedSeqs: readonly SessionSeq[],
): void {
  const raw: unknown = event.sourceEventSeqs
  // fork(context-editor): assistant/message replacements cite the surface nodes
  // they shadow, like every other surface type. Upstream refused citations here
  // because a replacement embeds its own stream, which made assistant answers
  // unrepresentable as 1:1 replacements; the coverage check below still applies.
  const sources = new Set<SessionSeq>()
  if (raw !== undefined) {
    if (!Array.isArray(raw)) {
      throw new Error(`sourceEventSeqs on event at seq ${event.seq} must be an array when present`)
    }
    if (raw.length === 0) {
      throw new Error('sourceEventSeqs must not be empty')
    }
    let nonEarlierSource: SessionSeq | undefined
    for (const source of raw) {
      if (!isEventSeq(source)) {
        throw new Error(`session event "${event.type}" sourceEventSeqs must densely contain non-negative safe integers`)
      }
      sources.add(source)
      if (nonEarlierSource === undefined && source >= event.seq) nonEarlierSource = source
    }
    if (sources.size !== raw.length) {
      throw new Error('sourceEventSeqs must not contain duplicates')
    }
    if (nonEarlierSource !== undefined) {
      throw new Error(`sourceEventSeqs must reference earlier events: ${nonEarlierSource} >= current seq ${event.seq}`)
    }
  }
  const missing = shadowedSeqs.filter(seq => !sources.has(seq))
  if (missing.length > 0) {
    throw new Error(`surface replace: sourceEventSeqs must include every shadowed surface node; missing ${missing.join(', ')}`)
  }
}

/** Resolve tool additions against their immutable historical request header. */
function assertDeveloperHeader(
  event: SessionEvent,
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
): void {
  if (event.type !== 'developer/message') return
  validateSessionEventData(event, `developer/message at seq ${event.seq}`)
  if (event.data.headerSeq === undefined) return
  const headerSeq = event.data.headerSeq
  const headerEvent = events[headerSeq - baseSeq]
  if (headerSeq >= event.seq || headerEvent?.type !== 'request/header') {
    throw new Error('developer/message headerSeq must reference an earlier request/header')
  }
  for (const block of event.data.message.content) {
    if (block.type !== 'tool-addition') continue
    const definitions = headerEvent.data.header.tools?.filter(tool => tool.name === block.toolName) ?? []
    if (definitions.length !== 1) {
      throw new Error(`developer/message tool-addition "${block.toolName}" must name exactly one tool in headerSeq ${headerSeq}`)
    }
    const definition = definitions[0] as ToolSchema
    if (typeof definition.description !== 'string' || !isRecord(definition.parameters)) {
      throw new Error(`developer/message tool-addition "${block.toolName}" requires a complete tool definition in headerSeq ${headerSeq}`)
    }
    if (Object.hasOwn(definition, 'deferLoading') && definition.deferLoading !== true) {
      throw new Error('developer/message referenced tool deferLoading must be true when present')
    }
  }
}

/**
 * Validate one event's surface metadata without checking membership in a log or surface.
 * @param event - event whose marker and source sequence values are inspected.
 * Unknown ignorable records retain opaque metadata and never change the surface.
 * @returns the validated operation, or undefined for a log-only or unknown ignorable event.
 * @throws when metadata violates event-local eligibility, marker, or source-sequence rules.
 */
export function validateSurfaceMetadata(event: SessionEvent): SurfaceOp | undefined {
  const op = surfaceOpOf(event)
  if (op !== undefined && op !== 'append'
    && (op.startSeq >= event.seq || op.endSeq >= event.seq)) {
    throw new Error(`surface replace at seq ${event.seq}: startSeq and endSeq must reference earlier events`)
  }
  if (op !== undefined) assertSourceEventReferences(event, [])
  return op
}

/** Locate one replacement range without mutating the current fold state. */
function replacementRange(
  state: SurfaceFoldState,
  op: Extract<SurfaceOp, { op: 'replace' }>,
): Pick<SurfaceReplacePlan, 'startIdx' | 'endIdx' | 'shadowedSeqs'> {
  const startIdx = state.nodes.indexOf(op.startSeq)
  if (startIdx === -1) {
    throw new Error(`surface replace: start seq ${op.startSeq} not found in surface`)
  }
  const endIdx = state.nodes.indexOf(op.endSeq)
  if (endIdx === -1) {
    throw new Error(`surface replace: end seq ${op.endSeq} not found in surface`)
  }
  if (startIdx > endIdx) {
    throw new Error(`surface replace: start seq ${op.startSeq} (index ${startIdx}) is after end seq ${op.endSeq} (index ${endIdx})`)
  }
  return {
    startIdx,
    endIdx,
    shadowedSeqs: state.nodes.slice(startIdx, endIdx + 1),
  }
}

/**
 * Deep structural equality over the session-event JSON value domain
 * (null/boolean/number/string, arrays, plain objects). Replaces
 * `node:util`'s isDeepStrictEqual to keep this module browser-safe.
 */
function isDeepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => isDeepEqualJson(item, b[i]))
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const aKeys = Object.keys(a)
  const bRecord = b as Record<string, unknown>
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every(key => Object.hasOwn(b, key) && isDeepEqualJson((a as Record<string, unknown>)[key], bRecord[key]))
}

/** Restrict a tool-result replacement to one current result's content.
 *
 * fork(context-editor): two Context Editor cases bypass the structural checks
 * because their replacements are wire-consistent by construction —
 * - an `'inserted'`/`'reverted'` marker marks an editor batch's
 *   re-materialized run: the copies carry their calls' pairing with them, and
 *   the slot event may shadow a multi-node run of mixed roles;
 * - restoring an excluded tool result re-materializes the cited original over
 *   its exclusion stub (a `user/message`), whose copy of the result keeps the
 *   call pairing intact.
 * Everything else keeps the strict one-result, content-only contract. */
function assertToolResultRewrite(
  event: SessionEvent,
  shadowedSeqs: readonly SessionSeq[],
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
): void {
  if (event.type !== 'tool/result') return
  const editorMode = contextEditMarkerOf(event)?.mode
  if (editorMode === 'inserted' || editorMode === 'reverted') return
  if (shadowedSeqs.length === 1) {
    const shadowed = events[shadowedSeqs[0] as number - baseSeq]
    if (shadowed !== undefined && contextEditMarkerOf(shadowed)?.mode === 'excluded') return
  }
  if (shadowedSeqs.length !== 1) {
    throw new Error('tool/result surface replacement must rewrite exactly one current node')
  }
  for (const originalSeq of shadowedSeqs) {
    const original = events[originalSeq - baseSeq]
    if (original?.type !== 'tool/result') {
      throw new Error('tool/result surface replacement must target a current tool/result')
    }
    const originalRest = { ...original.data } as Record<string, unknown>
    const replacementRest = { ...event.data } as Record<string, unknown>
    originalRest['message'] = {
      ...original.data.message,
      content: null,
    }
    replacementRest['message'] = {
      ...event.data.message,
      content: null,
    }
    if (!isDeepEqualJson(originalRest, replacementRest)) {
      throw new Error('tool/result surface replacement may change only content')
    }
  }
}

/**
 * Protect the system prompt at surface node 0. A replacement covering node 0
 * while that node is a `system/message` must itself be a `system/message` over
 * exactly that node; later system nodes carry no protection and a compaction
 * range may shadow them.
 */
function assertSystemHeadRewrite(
  event: SessionEvent,
  state: SurfaceFoldState,
  startIdx: number,
  shadowedSeqs: readonly SessionSeq[],
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
): void {
  if (startIdx !== 0) return
  const head = events[state.nodes[0] as number - baseSeq]
  if (head?.type !== 'system/message') return
  if (event.type !== 'system/message' || shadowedSeqs.length !== 1) {
    throw new Error('surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node')
  }
}

/** Validate one event at its replay boundary and prepare its atomic fold transition. */
function planSurfaceEvent(
  state: SurfaceFoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
  projections: readonly SessionMessageProjection[],
): SurfacePlan | undefined {
  if (event.seq !== expectedSeq) {
    throw new Error(`session event seq ${event.seq} is not contiguous; expected ${expectedSeq}`)
  }
  const surfaceOp = validateSurfaceMetadata(event)
  assertDeveloperHeader(event, events, baseSeq)
  const projection = projections.find(item => item.type === event.type)
  if (projection !== undefined) {
    return { kind: 'project', projection, messages: projection.project(event, {
      nodes: state.nodes, events, baseSeq, messages: state.projectedMessages,
    }) }
  }
  if (MESSAGE_PROJECTION_EVENT_TYPES.has(event.type)) {
    throw new Error(`session event "${event.type}" requires a message projection; load its owning plugin or supply its projection definition`)
  }
  if (surfaceOp === undefined) return
  if (surfaceOp === 'append') {
    return { kind: 'append', seq: event.seq }
  }
  const range = replacementRange(state, surfaceOp)
  assertSourceEventReferences(event, range.shadowedSeqs)
  assertToolResultRewrite(event, range.shadowedSeqs, events, baseSeq)
  assertSystemHeadRewrite(event, state, range.startIdx, range.shadowedSeqs, events, baseSeq)
  return {
    kind: 'replace',
    seq: event.seq,
    start: surfaceOp.startSeq,
    end: surfaceOp.endSeq,
    ...range,
  }
}

/** Apply one event and return replacement metadata only when one occurred. */
function applySurfaceEvent(
  state: SurfaceFoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
  events: readonly SessionEvent[],
  baseSeq: SessionLogOffset,
  projections: readonly SessionMessageProjection[],
): SurfaceFoldReplacement | undefined {
  const plan = planSurfaceEvent(state, event, expectedSeq, events, baseSeq, projections)
  return applySurfacePlan(state, plan)
}

/** Commit one previously validated surface transition. */
function applySurfacePlan(
  state: SurfaceFoldState,
  plan: SurfacePlan | undefined,
): SurfaceFoldReplacement | undefined {
  if (plan?.kind === 'append') {
    state.nodes.push(plan.seq)
  } else if (plan?.kind === 'replace') {
    state.nodes.splice(plan.startIdx, plan.endIdx - plan.startIdx + 1, plan.seq)
    state.replaceGeneration += 1
    state.contentGeneration += 1
  } else if (plan?.kind === 'project') {
    for (const [seq, message] of plan.messages) state.projectedMessages.set(seq, message)
    state.projections.add(plan.projection)
    state.contentGeneration += 1
  }
  if (plan?.kind !== 'replace') return
  return {
    seq: plan.seq,
    start: plan.start,
    end: plan.end,
    shadowedSeqs: plan.shadowedSeqs,
  }
}

/**
 * Replay a complete session log through the canonical surface fold.
 * @param events - session events in contiguous seq order.
 * @param projections - pure interpreters for plugin-owned message changes; required definitions must be supplied.
 * @returns detached current sequences and replacement history.
 * @throws when an interpreter is missing or an event violates its projection, surface metadata, source attribution, or replacement rules.
 */
export function foldSurface(events: readonly SessionEvent[], projections: readonly SessionMessageProjection[] = []): SurfaceFoldResult {
  const state = createFoldState()
  const replacements: SurfaceFoldReplacement[] = []
  for (const [index, event] of events.entries()) {
    const replacement = applySurfaceEvent(
      state,
      event,
      SessionSeq(index),
      events,
      SessionLogOffset(0),
      projections,
    )
    if (replacement !== undefined) replacements.push(replacement)
  }
  return { nodes: [...state.nodes], replacements, projectedMessages: new Map(state.projectedMessages) }
}

/** Incremental ordered surface view and append-boundary validator. */
export class SurfaceManager implements SessionSurface {
  /** Shared transition state; replacement history is not retained. */
  private _state = createFoldState()
  /** Last processed absolute seq. */
  private _lastProcessedSeq: SessionSeqCursor
  /** Candidate already validated by `validateNext`, pending exact log admission. */
  private _pendingPlan: { event: SessionEvent; expectedSeq: SessionSeq; plan: SurfacePlan | undefined } | undefined

  /**
   * @param log - Contiguous complete log or loaded event window.
   * @param baseSeq - Absolute sequence of the window's first event.
   * @param projections - live borrowed definitions; removing a used definition invalidates further reads.
   */
  constructor(
    private log: readonly SessionEvent[],
    private readonly baseSeq: SessionLogOffset = SessionLogOffset(0),
    private readonly projections: readonly SessionMessageProjection[] = [],
  ) {
    this._lastProcessedSeq = baseSeq === 0 ? -1 : SessionSeq(baseSeq - 1)
  }

  /**
   * Validate the next candidate without mutating the committed surface.
   * @param event - candidate event that has not entered the log yet.
   */
  validateNext(event: SessionEvent): void {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    const expectedSeq = SessionSeq(this.baseSeq + this.log.length)
    this._pendingPlan = {
      event,
      expectedSeq,
      plan: planSurfaceEvent(this._state, event, expectedSeq, this.log, this.baseSeq, this.projections),
    }
  }

  /** Monotonic count of folded positional replacements. */
  get replaceGeneration(): number {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.replaceGeneration
  }

  /** Monotonic count of committed changes to existing model-visible content. */
  get contentGeneration(): number {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.contentGeneration
  }

  /**
   * Project one message with every committed message projection applied.
   * @param event - message-producing or log-only event.
   * @returns its immutable projected message, or null when it produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return deriveEventMessage(event, this._state.projectedMessages)
  }

  /** Surface event sequences in model-visible order. */
  get nodes(): readonly SessionSeq[] {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.nodes
  }

  /** Fold events appended since the previous access. */
  private _processDelta(): void {
    const tailSeq = this.baseSeq + this.log.length - 1
    for (let seq = this._lastProcessedSeq + 1; seq <= tailSeq; seq++) {
      const index = seq - this.baseSeq
      // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
      const event = this.log[index]!
      const pending = this._pendingPlan
      if (pending?.event === event && pending.expectedSeq === seq) {
        applySurfacePlan(this._state, pending.plan)
      } else {
        applySurfaceEvent(this._state, event, SessionSeq(seq), this.log, this.baseSeq, this.projections)
      }
      if (pending !== undefined && pending.expectedSeq <= seq) this._pendingPlan = undefined
      this._lastProcessedSeq = SessionSeq(seq)
    }
  }

  /** Cached messages cannot outlive the definitions that interpreted their log. */
  private _assertProjections(): void {
    const candidate = this._pendingPlan
    const pending = candidate !== undefined && this.log[candidate.expectedSeq - this.baseSeq] === candidate.event
      ? candidate.plan : undefined
    const required = pending?.kind === 'project'
      ? [...this._state.projections, pending.projection]
      : this._state.projections
    for (const projection of required) {
      if (!this.projections.includes(projection)) {
        throw new Error(`session message projection "${projection.type}" was removed or replaced; restore the session with its owning plugin`)
      }
    }
  }
}

// fork(context-editor): replacement-marker helpers shared by the host and the
// client fold. They read the event-data marker written by the Context Editor.
type ContextEditMarker = { readonly mode?: string }

/**
 * The Context Editor replacement marker of an event, when present.
 * @param event - a session event; only its `data` field is read.
 * @returns the replacement marker, or undefined when the event carries none.
 */
export function contextEditMarkerOf(event: { readonly data?: unknown }): ContextEditMarker | undefined {
  const marker = (event.data as { contextEdit?: ContextEditMarker } | undefined)?.contextEdit
  return marker
}

/**
 * Whether a durable surface event is a Context Editor replacement.
 * @param event - a session event; its `data` marker and `surfaceOp` are read.
 * @returns true when the event carries the replacement marker and a surface op.
 */
export function isContextEditReplacement(event: { readonly data?: unknown; readonly surfaceOp?: unknown }): boolean {
  return contextEditMarkerOf(event) !== undefined && typeof event.surfaceOp === 'object' && event.surfaceOp !== null
}

/** One intake entry the client fold reads: the event plus its surface metadata. */
export interface ContextEditIntakeEntry {
  readonly event: {
    readonly data?: unknown
    readonly surfaceOp?: unknown
    readonly sourceEventSeqs?: readonly number[]
  }
}

/**
 * The surface seqs that context-edit replacements shadow, for intake filtering.
 * @param entries - one intake entry per candidate replacement event.
 * @returns the seqs the replacements shadow: cited source seqs when present, else the replace range.
 */
export function contextEditShadowedSeqs(entries: readonly ContextEditIntakeEntry[]): Set<number> {
  const shadowed = new Set<number>()
  const bySeq = new Map<number, ContextEditIntakeEntry>()
  for (const entry of entries) {
    const seq = (entry.event as { seq?: unknown }).seq
    if (typeof seq === 'number' && Number.isSafeInteger(seq)) bySeq.set(seq, entry)
  }
  for (const { event } of entries) {
    if (contextEditMarkerOf(event) === undefined) {
      // fork(context-editor): an unmarked replacement — a restore putting the
      // originals back, or a newer fold over an older one — supersedes every
      // message event it cites: the old checkpoint marker retires, and a
      // restore's re-materialized tail copies replace the old tail rows
      // instead of duplicating them in the transcript. System and developer
      // replacements are not context-editor restores and keep their own
      // replacement semantics.
      const eventType = (event as { readonly type?: unknown }).type
      if ((eventType === 'user/message' || eventType === 'assistant/message' || eventType === 'tool/result')
        && typeof event.surfaceOp === 'object' && event.surfaceOp !== null) {
        if (isCompactionCheckpointEvent(event)) {
          // A fold checkpoint retires only earlier checkpoint markers from the
          // surface; its folded messages stay in the log for the Trajectory
          // view, and Chat hides them through the folded ranges.
          for (const seq of event.sourceEventSeqs ?? []) {
            const cited = bySeq.get(seq)?.event
            if (isCompactionCheckpointEvent(cited ?? {})) shadowed.add(seq)
          }
          continue
        }
        for (const seq of event.sourceEventSeqs ?? []) {
          const citedType = (bySeq.get(seq)?.event as { readonly type?: unknown } | undefined)?.type
          // Compaction lifecycle records stay readable in the Trajectory/log
          // views even when their checkpoint is superseded; only the surface
          // message events retire from Chat.
          if (citedType === 'system/message' || citedType === 'developer/message'
            || (typeof citedType === 'string' && citedType.startsWith('compaction/'))) continue
          shadowed.add(seq)
        }
      }
      continue
    }
    const op = event.surfaceOp
    if (typeof op !== 'object' || op === null) continue
    const replaceOp = op as { op?: string; startSeq?: number; endSeq?: number }
    if (replaceOp.op !== 'replace') continue
    if (event.sourceEventSeqs !== undefined) {
      for (const seq of event.sourceEventSeqs) shadowed.add(seq)
      continue
    }
    for (let seq = Number(replaceOp.startSeq); seq <= Number(replaceOp.endSeq); seq += 1) shadowed.add(seq)
  }
  return shadowed
}

/**
 * The seq a Context Editor replacement presents at: the earliest event it
 * cites. Every view anchor (bubble position, row position, turn membership)
 * uses this instead of the replacement's own log seq, so an edit renders
 * where its original sat. Non-replacements yield undefined.
 * @param event - a session event; marker, surface op, and citations are read.
 * @returns the earliest cited seq, or undefined when the event is not a replacement.
 */
export function contextEditAnchorSeq(event: {
  readonly data?: unknown
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: readonly number[]
}): number | undefined {
  if (!isContextEditReplacement(event)) return undefined
  const cited = event.sourceEventSeqs
  if (cited === undefined || cited.length === 0) return undefined
  let earliest = cited[0] ?? Number.POSITIVE_INFINITY
  for (const seq of cited) {
    if (seq < earliest) earliest = seq
  }
  return earliest
}

/**
 * The earliest seq an unmarked restored surface message cites. Checkpoint
 * expansion and row restores re-materialize messages as fresh events that cite
 * the originals they replace; Chat sorts and groups those rows by the original
 * slot while the restore replacement shadows the old copies.
 * @param event - a session event; type, marker, and citations are read.
 * @returns the earliest cited seq, or undefined for a non-restored event.
 */
export function restoredAnchorSeq(event: {
  readonly type?: unknown
  readonly data?: unknown
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: readonly number[]
}): number | undefined {
  if (contextEditMarkerOf(event) !== undefined) return undefined
  if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'tool/result') return undefined
  const cited = event.sourceEventSeqs
  if (!Array.isArray(cited) || cited.length === 0) return undefined
  let earliest = Number(cited[0])
  for (const seq of cited) {
    const value = Number(seq)
    if (Number.isSafeInteger(value) && value < earliest) earliest = value
  }
  return Number.isSafeInteger(earliest) ? earliest : undefined
}

// fork(context-editor): the Chat transcript reduces folded history to its
// summary. Every compaction checkpoint carries the log range it shadowed on
// the event itself (its replace surfaceOp), so the client fold can hide the
// whole range without depending on marker nodes — which disappear when a
// checkpoint is edited or restored, while the dead history must not reappear.

/**
 * Whether an event is a compaction checkpoint message (structural read).
 * @param event - a session event; only its `data` field is read.
 * @returns true for the `compact-checkpoint` source kind.
 */
export function isCompactionCheckpointEvent(event: { readonly data?: unknown }): boolean {
  return (event.data as { source?: { kind?: unknown } } | undefined)?.source?.kind === 'compact-checkpoint'
}

/** One compaction checkpoint's shadowed log range, as the transcript reads it. */
export interface CompactionFoldedRange {
  /** First shadowed log seq, inclusive. */
  readonly start: number
  /** Last shadowed log seq, inclusive. */
  readonly end: number
}

/**
 * The log-seq ranges compaction checkpoints shadow, for transcript reduction.
 * Ranges come from every checkpoint-shaped event in the window — on-surface or
 * not — so history a fold took stays hidden across edits and restores alike,
 * while restored rows (re-materialized under fresh seqs outside the range)
 * keep rendering.
 * @param entries - one intake entry per candidate checkpoint event.
 * @returns the shadowed ranges in event order, de-duplicated.
 */
export function compactionFoldedRanges(entries: readonly ContextEditIntakeEntry[]): CompactionFoldedRange[] {
  const ranges: CompactionFoldedRange[] = []
  const seen = new Set<string>()
  for (const { event } of entries) {
    if (!isCompactionCheckpointEvent(event)) continue
    const op = event.surfaceOp
    if (typeof op !== 'object' || op === null) continue
    const replaceOp = op as { op?: string; startSeq?: number; endSeq?: number }
    if (replaceOp.op !== 'replace') continue
    const range = { start: Number(replaceOp.startSeq), end: Number(replaceOp.endSeq) }
    const key = `${String(range.start)}..${String(range.end)}`
    if (seen.has(key)) continue
    seen.add(key)
    ranges.push(range)
  }
  return ranges
}
