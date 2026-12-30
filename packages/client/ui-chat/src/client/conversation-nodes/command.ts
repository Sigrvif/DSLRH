import type { Context } from '@deepseek-ai/cordis'
import type {
  CommandNode, CompactionSummaryNode, ConversationMatch, ConversationNodeContext, ConversationNodeDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { CompactionCheckpointSource } from '@deepseek-ai/dsh-compaction/checkpoint'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type {} from '@deepseek-ai/dsh-commands/types'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import type { ManualCompactionChatData } from '../contract/chat-nodes.ts'
import { chatNode } from './common.ts'

declare module '../contract/chat-nodes.ts' {
  interface ChatNodeDataMap {
    /** Ordinary slash-command lifecycle. */
    command: CommandNode
    /** Manual compact command combined with its compaction transaction. */
    'manual-compaction': ManualCompactionChatData
  }
}

type CommandId = CommandNode['commandId']

const COMPACT_KIND: CompactionCheckpointSource['kind'] = 'compact-checkpoint'

interface CommandState {
  readonly command: CommandNode
  readonly summary?: ConversationMatch
  readonly checkpoint?: ConversationMatch
}

interface CompactionEvidence {
  readonly summary?: ConversationMatch
  readonly checkpoint?: ConversationMatch
}

function commandFromRun(match: ConversationMatch): CommandNode {
  if (match.event.type !== 'command/run') throw new Error('command start requires command/run')
  const data = match.event.data
  return {
    kind: 'command',
    seq: match.event.seq,
    time: match.event.time,
    commandId: data.commandId,
    name: data.name,
    args: data.args ?? null,
    outcome: null,
  }
}

function commandFromDone(match: ConversationMatch, previous?: CommandNode): CommandNode {
  if (match.event.type !== 'command/done') throw new Error('command update requires command/done')
  const data = match.event.data
  const sourceEventSeq = data.kind === 'success'
    && data.sourceEventSeq !== undefined
    && Number.isSafeInteger(data.sourceEventSeq) && data.sourceEventSeq >= 0
    ? data.sourceEventSeq
    : undefined
  return {
    kind: 'command',
    seq: previous?.seq ?? match.event.seq,
    time: previous?.time ?? match.event.time,
    commandId: data.commandId,
    name: previous?.name ?? null,
    args: previous?.args ?? null,
    outcome: {
      kind: data.kind,
      ...data.text === undefined ? {} : { text: data.text },
      ...sourceEventSeq === undefined ? {} : { sourceEventSeq },
    },
  }
}

/**
 * Read correlation identity from a compaction replacement checkpoint.
 * @param event - candidate Session event.
 * @returns correlated compaction and optional command identity.
 */
function compactSource(event: Parameters<ConversationNodeDefinition['match']>[0]): {
  compactionId: string
  sourceCommandId?: CommandId
} | undefined {
  if (event.type !== 'user/message' || !isReplacementSurfaceEvent(event)) return undefined
  const source = event.data.source as {
    kind?: unknown
    compactionId?: unknown
    sourceCommandId?: CommandId
  }
  if (source.kind !== COMPACT_KIND || typeof source.compactionId !== 'string') return undefined
  return {
    compactionId: source.compactionId,
    ...source.sourceCommandId === undefined ? {} : { sourceCommandId: source.sourceCommandId },
  }
}

// fork(context-editor): the 2.4.56 preserved-context markers wrap durable user
// prompts and workspace instructions inside the checkpoint frame. Keep that
// content visible in Chat; only the HTML comment markers are structural.
const PRESERVED_CONTEXT_OPEN = '<!-- context-fold:preserved-context:start -->'
const PRESERVED_CONTEXT_CLOSE = '<!-- context-fold:preserved-context:end -->'

function readableCheckpointText(text: string): string {
  const open = text.indexOf(PRESERVED_CONTEXT_OPEN)
  if (open === -1) return text
  const close = text.indexOf(PRESERVED_CONTEXT_CLOSE, open + PRESERVED_CONTEXT_OPEN.length)
  if (close === -1) return text
  const before = text.slice(0, open).trim()
  const preserved = text.slice(open + PRESERVED_CONTEXT_OPEN.length, close).trim()
  const after = text.slice(close + PRESERVED_CONTEXT_CLOSE.length).trim()
  return [before, preserved, after].filter(part => part !== '').join('\n\n')
}

/**
 * Read a checkpoint's own framed summary text. An edited checkpoint is the
 * claimant (its citation points at the pre-edit event, not a summary event),
 * and its frame carries the edited payload — this keeps the marker honest.
 * The frame tags are replicated inline: the host constants live in
 * `@deepseek-ai/dsh-context-editor`, not on the client graph.
 * @param data - the checkpoint replacement event's data.
 * @returns the summary text between the frame tags, or null when unframed.
 */
function framedSummaryOf(data: unknown): string | null {
  const content = (data as { content?: ContentBlock[] }).content
  if (content === undefined || content.length < 3) return null
  const leading = content[0]
  const trailing = content.at(-1)
  if (leading?.type !== 'text' || trailing?.type !== 'text') return null
  if (!leading.text.trimEnd().endsWith('<compacted-summary>')) return null
  if (trailing.text.trim() !== '</compacted-summary>') return null
  const text = content.slice(1, -1)
    .map((block) => {
      if (block.type !== 'text') return ''
      return readableCheckpointText(block.text)
    })
    .filter(part => part !== '')
    .join('\n')
  return text.trim() === '' ? null : text
}

/**
 * Where a checkpoint presents: the first seq its replace op shadowed. A
 * checkpoint event appends at the log tail while its surface slot sits where
 * the fold happened (an engine fold, an edited checkpoint, or a re-fold over
 * restored rows), so the log seq would sort it after newer history.
 * @param event - the checkpoint replacement event.
 * @returns the shadowed range's first seq, or undefined when unset.
 */
function checkpointAnchorSeq(event: Parameters<ConversationNodeDefinition['match']>[0]): number | undefined {
  const op = (event as { surfaceOp?: { op?: unknown; startSeq?: unknown } }).surfaceOp
  return op?.op === 'replace' && Number.isSafeInteger(op.startSeq) ? Number(op.startSeq) : undefined
}

/**
 * Build the visible summary marker from optional lifecycle evidence.
 * @param match - compaction/summary Match, when loaded.
 * @param checkpoint - replacement checkpoint Match.
 * @returns final compaction summary Node data.
 */
function compactSummary(match: ConversationMatch | undefined, checkpoint: ConversationMatch): CompactionSummaryNode {
  // fork(context-editor): the claimed checkpoint's own frame is the primary
  // source — it is byte-identical to the summary event's payload for a fresh
  // fold, and for an edited checkpoint (the claimant is the edit replacement)
  // it is the only source carrying the edited payload. The summary event is
  // the fallback for producers that wrote an unframed checkpoint.
  let summary = framedSummaryOf(checkpoint.event.data)
  let shadowedItemCount: number | null = null
  let shadowedTokenCount: number | null = null
  if (match?.event.type === 'compaction/summary') {
    const data = match.event.data
    if (summary === null && Array.isArray(data.summary)) {
      const text = data.summary
        .map(block => block.type === 'text' ? readableCheckpointText(block.text) : '')
        .join('')
      summary = text.trim() === '' ? null : text
    }
    shadowedItemCount = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.length : null
    shadowedTokenCount = Number.isSafeInteger(data.shadowedTokenCount)
      && data.shadowedTokenCount >= 0
      ? data.shadowedTokenCount
      : null
  }
  return {
    kind: 'compaction',
    // fork(context-editor): the checkpoint presents at the slot its fold took.
    seq: checkpointAnchorSeq(checkpoint.event) ?? checkpoint.event.seq,
    time: checkpoint.event.time,
    summary,
    summaryEventSeq: match?.event.seq ?? null,
    shadowedItemCount,
    shadowedTokenCount,
  }
}

function fallbackState(context: ConversationNodeContext<CommandState>): CommandState | undefined {
  const done = context.matches.find(match => match.event.type === 'command/done')
  const checkpoint = context.matches.find(match => compactSource(match.event) !== undefined)
  const summary = context.matches.find(match => match.event.type === 'compaction/summary')
  if (checkpoint === undefined) return done === undefined ? undefined : { command: commandFromDone(done) }
  const source = compactSource(checkpoint.event)
  if (source?.sourceCommandId === undefined) return done === undefined ? undefined : { command: commandFromDone(done) }
  const fallbackCommand = done === undefined
    ? {
      kind: 'command' as const,
      seq: checkpoint.event.seq,
      time: checkpoint.event.time,
      commandId: source.sourceCommandId,
      name: 'compact',
      args: null,
      outcome: null,
    }
    : { ...commandFromDone(done), name: 'compact' }
  return {
    command: fallbackCommand,
    checkpoint,
    ...summary === undefined ? {} : { summary },
  }
}

/**
 * Fold shared compaction evidence into a Definition-owned State.
 * @param state - current business State carrying optional compaction evidence.
 * @param match - next compaction lifecycle Match.
 * @returns adopted State, preserving reference identity when the Match adds no evidence.
 */
export function updateCompactionState<State extends CompactionEvidence>(
  state: State,
  match: ConversationMatch,
): State {
  if (match.event.type === 'compaction/summary') return { ...state, summary: match }
  if (compactSource(match.event) !== undefined) return { ...state, checkpoint: match }
  return state
}

/** Slash-command lifecycle, including integrated manual compaction, Definition. */
export const commandDefinition: ConversationNodeDefinition<CommandState> = {
  kind: 'command',
  target: 'chat',
  match: (event) => {
    if (event.type === 'command/run') {
      return { id: String(event.data.commandId), role: 'start' }
    }
    if (event.type === 'command/done') {
      return { id: String(event.data.commandId), role: 'update' }
    }
    const checkpoint = compactSource(event)
    if (checkpoint?.sourceCommandId !== undefined) {
      return { id: String(checkpoint.sourceCommandId), role: 'update' }
    }
    if (event.type === 'compaction/start'
      || event.type === 'compaction/summary'
      || event.type === 'compaction/end') {
      if (event.data.sourceCommandId !== undefined) {
        return { id: String(event.data.sourceCommandId), role: 'update' }
      }
    }
    return null
  },
  start: (_context, match) => ({ command: commandFromRun(match) }),
  update: (context, match) => {
    if (match.event.type === 'command/done') {
      return { ...context.state, command: commandFromDone(match, context.state.command) }
    }
    return updateCompactionState(context.state, match)
  },
  buildViewNode: (context) => {
    const state = context.state ?? fallbackState(context)
    if (state === undefined) return null
    if (state.command.name !== 'compact') {
      return chatNode(context, 'command', state.command.seq, state.command)
    }
    const compaction = state.checkpoint === undefined
      ? null
      : compactSummary(state.summary, state.checkpoint)
    const data: ManualCompactionChatData = { command: state.command, compaction }
    // fork(context-editor): the fold marker stands alone at turn level — it is
    // context state, not step-run activity, and must not hide in a collapsed run.
    return chatNode(context, 'manual-compaction', compaction?.seq ?? state.command.seq, data, { groupTree: 'turn' })
  },
}

/**
 * Register the command lifecycle business contribution.
 * @param ctx - owning UI Conversation context.
 */
export function registerCommandConversationNode(ctx: Context): void {
  ctx.uiConversation.events.register(commandDefinition)
}

/** Shared structural checkpoint recognizer for automatic compaction. */
export { compactSource, compactSummary }
