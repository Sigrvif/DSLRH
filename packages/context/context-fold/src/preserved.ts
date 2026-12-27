/**
 * Deterministic preserved-context handling for context folds.
 *
 * Folded human messages are durable constraints, while workspace instruction
 * updates are versioned documents. Exact duplicate content is stored once, an
 * updated workspace source replaces only its older rendered sections, and
 * ambiguous/legacy inputs stay opaque instead of being dropped.
 * @module
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { messageOf } from './fold.ts'
import { PRESERVED_CLOSE, PRESERVED_OPEN } from './summary.ts'

/** Explanatory line placed once above a non-empty preserved-context block. */
export const PRESERVED_HEADER = 'Preserved verbatim from folded history (durable constraints and requests; keep these on later folds):'

const PRESERVED_LABEL_RE = /^\[(user message|workspace instructions) seq (\d+)\]\s*$/gmu
const WORKSPACE_HEADING_RE =
  /^(Additional instructions from|Updated instructions from|Instructions from|Instructions removed): ([^\r\n]+)$/gmu
// Closed vocabulary: only bare status acknowledgements with no added request
// or conditional are omitted. Anything with another clause is preserved.
const PURE_ACK_RE = /^(?:looks?\s+good(?:\.\s*approved)?|sounds?\s+good|good|ok(?:ay)?|great|approved)[.!]?$/iu

type PreservedKind = 'user message' | 'workspace instructions'

interface PreservedRecord {
  kind: PreservedKind
  seq: number
  body: string
  sourcePath?: string
}

interface InstructionChange {
  action: 'set' | 'replace' | 'remove'
  path: string
}

interface WorkspaceSection {
  path?: string
  body: string
}

function textOf(content: readonly ContentBlock[]): string {
  return content
    .map(block => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
    .join('')
}

function extractPreservedContext(content: readonly ContentBlock[]): string | undefined {
  const text = textOf(content)
  const start = text.indexOf(PRESERVED_OPEN)
  const end = text.indexOf(PRESERVED_CLOSE, start + PRESERVED_OPEN.length)
  if (start < 0 || end < 0) return undefined
  const inner = text.slice(start + PRESERVED_OPEN.length, end).trim()
  return inner === '' ? undefined : inner
}

function stripLeadingPreservedHeaders(text: string): string {
  const lines = text.split(/\r?\n/u)
  while (lines.length > 0 && (lines[0] === '' || lines[0] === PRESERVED_HEADER)) lines.shift()
  return lines.join('\n')
}

function parseInstructionChanges(source: { changes?: unknown }): InstructionChange[] | undefined {
  if (!Array.isArray(source.changes) || source.changes.length === 0) return undefined
  const changes: InstructionChange[] = []
  for (const value of source.changes) {
    if (typeof value !== 'object' || value === null) return undefined
    const change = value as { action?: unknown; path?: unknown }
    if (change.action !== 'set' && change.action !== 'replace' && change.action !== 'remove') return undefined
    if (typeof change.path !== 'string' || change.path.trim() === '') return undefined
    changes.push({ action: change.action, path: change.path.trim() })
  }
  return changes
}

function splitWorkspaceSections(text: string, changes: readonly InstructionChange[]): WorkspaceSection[] | undefined {
  const matches = [...text.matchAll(WORKSPACE_HEADING_RE)]
  if (matches.length !== changes.length) return undefined
  const sections: WorkspaceSection[] = []
  const first = matches[0]
  if (first === undefined) return undefined
  const prefix = text.slice(0, first.index).trim()
  if (prefix !== '' && prefix !== '<system-reminder>') sections.push({ body: prefix })
  for (const [index, match] of matches.entries()) {
    const change = changes[index]
    const matchIndex = match.index
    if (change === undefined) return undefined
    const heading = match[1]
    const path = (match[2] ?? '').trim()
    if (path !== change.path) return undefined
    const allowed = change.action === 'set'
      ? heading === 'Additional instructions from' || heading === 'Instructions from'
      : change.action === 'replace'
        ? heading === 'Updated instructions from'
        : heading === 'Instructions removed'
    if (!allowed) return undefined
    const next = matches[index + 1]
    const end = next?.index ?? text.length
    sections.push({ path, body: text.slice(matchIndex, end).trim() })
  }
  return sections
}

function workspaceRecords(event: SessionEvent, seq: number): PreservedRecord[] {
  const message = messageOf(event)
  if (message === undefined) return []
  const text = textOf(message.content).trim()
  if (text === '') return []
  const source = message.source as { kind?: unknown; changes?: unknown }
  const changes = source.kind === 'agent-instructions' ? parseInstructionChanges(source) : undefined
  const sections = changes === undefined ? undefined : splitWorkspaceSections(text, changes)
  if (sections === undefined) {
    return [{ kind: 'workspace instructions', seq, body: text }]
  }
  return sections.map(section => ({
    kind: 'workspace instructions' as const,
    seq,
    body: section.body,
    ...(section.path === undefined ? {} : { sourcePath: section.path }),
  }))
}

function isBoundaryEvent(events: readonly SessionEvent[], kind: PreservedKind, seq: number): boolean {
  const event = events[seq]
  if (event === undefined) return true
  if (event.type !== 'user/message') return false
  const sourceKind = (event.data.source as { kind?: unknown }).kind
  return kind === 'user message' ? sourceKind === 'user' : sourceKind === 'agent-instructions'
}

function inheritedRecordsFor(
  events: readonly SessionEvent[],
  kind: PreservedKind,
  seq: number,
  storedBody: string,
): PreservedRecord[] {
  const event = events[seq]
  if (kind === 'workspace instructions') {
    if (event !== undefined && event.type === 'user/message'
      && (event.data.source as { kind?: unknown }).kind === 'agent-instructions') {
      const replayed = workspaceRecords(event, seq)
      if (replayed.length > 0) return replayed
    }
    return storedBody === '' ? [] : [{ kind, seq, body: storedBody }]
  }
  if (event !== undefined && event.type === 'user/message' && (event.data.source as { kind?: unknown }).kind === 'user') {
    const text = textOf(event.data.content).trim()
    if (text !== '') return [{ kind, seq, body: text }]
  }
  return storedBody === '' ? [] : [{ kind, seq, body: storedBody }]
}

function parseInheritedRecords(events: readonly SessionEvent[], inherited: string): PreservedRecord[] {
  const labels: Array<{ kind: PreservedKind; seq: number; labelStart: number; bodyStart: number }> = []
  const seenLabels = new Set<string>()
  for (const match of inherited.matchAll(PRESERVED_LABEL_RE)) {
    const matchIndex = match.index
    const kind: PreservedKind = match[1] === 'user message' ? 'user message' : 'workspace instructions'
    const seq = Number(match[2])
    if (!Number.isSafeInteger(seq) || seq < 0) continue
    if (!isBoundaryEvent(events, kind, seq)) continue
    const key = `${kind}\u0000${String(seq)}`
    if (seenLabels.has(key)) continue
    seenLabels.add(key)
    labels.push({ kind, seq, labelStart: matchIndex, bodyStart: matchIndex + match[0].length })
  }
  if (labels.length === 0) {
    const opaque = stripLeadingPreservedHeaders(inherited).trim()
    return opaque === '' ? [] : [{ kind: 'workspace instructions', seq: 0, body: opaque }]
  }
  const records: PreservedRecord[] = []
  for (const [index, label] of labels.entries()) {
    const next = labels[index + 1]
    const end = next?.labelStart ?? inherited.length
    const body = inherited.slice(label.bodyStart, end).trim()
    records.push(...inheritedRecordsFor(events, label.kind, label.seq, body))
  }
  return records
}

function normalizeRecords(records: readonly PreservedRecord[]): PreservedRecord[] {
  const selected: Array<PreservedRecord | undefined> = []
  const latestWorkspace = new Map<string, { index: number; seq: number }>()
  for (const record of records) {
    if (record.kind === 'user message' && PURE_ACK_RE.test(record.body)) continue
    if (record.kind === 'workspace instructions' && record.sourcePath !== undefined) {
      const previous = latestWorkspace.get(record.sourcePath)
      if (previous !== undefined) {
        if (record.seq < previous.seq) continue
        selected[previous.index] = undefined
      }
      latestWorkspace.set(record.sourcePath, { index: selected.length, seq: record.seq })
    }
    selected.push(record)
  }
  const seenContent = new Set<string>()
  const deduped: PreservedRecord[] = []
  for (const record of selected) {
    if (record === undefined) continue
    if (seenContent.has(record.body)) continue
    seenContent.add(record.body)
    deduped.push(record)
  }
  return deduped
}

/**
 * Collect folded user messages and workspace instructions into durable
 * preserved parts, deduplicating exact content and superseded workspace
 * versions while preserving unrecognized input verbatim.
 * @param events - full session event log.
 * @param shadowedSeqs - seqs covered by the fold plan.
 * @returns formatted preserved-context parts.
 */
export function preservedContext(events: readonly SessionEvent[], shadowedSeqs: readonly number[]): string[] {
  const records: PreservedRecord[] = []
  for (const seq of shadowedSeqs) {
    const event = events[seq]
    if (event?.type !== 'user/message') continue
    const message = messageOf(event)
    if (message === undefined) continue
    const source = message.source as { kind?: unknown }
    if (source.kind === 'compact-checkpoint') {
      const inherited = extractPreservedContext(message.content)
      if (inherited !== undefined) records.push(...parseInheritedRecords(events, inherited))
      continue
    }
    if (source.kind === 'user') {
      const text = textOf(message.content).trim()
      if (text !== '') records.push({ kind: 'user message', seq, body: text })
      continue
    }
    if (source.kind === 'agent-instructions') {
      records.push(...workspaceRecords(event, seq))
    }
  }
  return normalizeRecords(records).map(record => `[${record.kind} seq ${String(record.seq)}]\n${record.body}`)
}

/**
 * Place the deterministic preserved-context block ahead of the model's summary.
 * @param preserved - formatted preserved-context parts.
 * @param summary - model-written summary body.
 * @returns the complete stored fold summary text.
 */
export function composeFoldSummary(preserved: readonly string[], summary: string): string {
  if (preserved.length === 0) return summary
  return `${PRESERVED_OPEN}\n${PRESERVED_HEADER}\n\n${preserved.join('\n\n')}\n${PRESERVED_CLOSE}\n\n${summary}`
}
