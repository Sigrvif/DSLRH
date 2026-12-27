/** The compress tool: gates, fold execution, and result rendering. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, foldSurface } from '@deepseek-ai/dsh-session'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { deriveFoldRecords } from '../src/fold.ts'
import { COMPRESS_DESCRIPTION } from '../src/prompts.ts'
import { registerFoldTools, type ResolvedFoldConfig } from '../src/tools.ts'
import { addTurn, plainSession } from './fixtures.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

const CONFIG: ResolvedFoldConfig = {
  enabled: true,
  keepLast: 2,
  minFoldChars: 1,
  minSummaryChars: 20,
  decompressCapChars: 24000,
  searchLimit: 8,
  nudgeGrowthRatio: 0.1,
  pressureNudgeRatio: 0.75,
  nudgeMinRatio: 0.2,
  nudgeAdviseRatio: 0.5,
  nudgeInfoMaxTokens: 300000,
  nudgeDemandRatio: 0.7,
  nudgeDemandTokens: 600000,
  nudgeUrgentRatio: 0.85,
}

const SUMMARY = [
  'Topic: fold feature',
  'Decisions and constraints: folds are model-driven checkpoints',
  'Files and line numbers: src/fold.ts:1',
  'Commands and ids: none',
  'Open questions and dead ends: none',
  'Open objectives: ship the fold feature.',
].join('\n')

async function mounted(config: ResolvedFoldConfig = CONFIG) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  const dispose = registerFoldTools(ctx, config)
  const call = (session: Session | undefined, arguments_: unknown) => executeToolFixture(ctx, {
    name: 'compress',
    arguments: arguments_,
    callId: ToolCallId('compress-call'),
    signal: new AbortController().signal,
    ...(session === undefined ? {} : { agent: { session } as unknown as Agent }),
  })
  return { ctx, call, dispose }
}

function bigSession(id: string): Session {
  const session = Session.create(SessionId(id))
  addTurn(session, 1, [
    { kind: 'user', text: 'first user message stays visible' },
    { kind: 'assistant', text: 'assistant answer one with enough body text to fold away '.repeat(8) },
    { kind: 'user', text: 'second user message' },
    { kind: 'assistant', text: 'assistant answer two with enough body text to fold away '.repeat(8) },
    { kind: 'user', text: 'recent user message' },
    { kind: 'assistant', text: 'recent assistant answer' },
  ])
  return session
}

interface CompressValue {
  ok: boolean
  folded?: number
  savedTokens?: number
  checkpointSeq?: number
  foldId?: string
  reason?: string
  hint?: string
}

function valueOf(result: ToolExecutionResult): CompressValue {
  if (result.isError) throw new Error(`compress failed: ${JSON.stringify(result.content)}`)
  return result.value as unknown as CompressValue
}

interface WorkspaceChange {
  action: 'set' | 'replace' | 'remove'
  path: string
}

function appendWorkspace(session: Session, text: string, changes: readonly WorkspaceChange[]): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'agent-instructions',
      form: 'instructions',
      changes: changes.map((change, index) => ({
        ...change,
        scope: change.path,
        digest: `digest-${String(index)}`,
      })),
    } as never,
  }), { surfaceOp: 'append' })
}

function workspaceReminder(sections: readonly { path: string; content: string }[]): string {
  return [
    '<system-reminder>',
    sections
      .map(section => `Additional instructions from: ${section.path}\n\n${section.content}`)
      .join('\n\n'),
    '</system-reminder>',
  ].join('\n')
}

function lastCheckpointText(session: Session): string {
  const checkpoints = session.snapshotEvents().filter(event =>
    event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
  const last = checkpoints.at(-1)
  if (last === undefined || last.type !== 'user/message') return ''
  return last.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

describe('compress tool', () => {
  it('folds the planned range and records the checkpoint in the log', async () => {
    const session = Session.create(SessionId('compress-happy'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with enough body text to fold away '.repeat(8) },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold away '.repeat(8) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const result = await call(session, { summary: SUMMARY })
    const value = valueOf(result)
    expect(value.ok).toBe(true)
    expect(value.folded).toBe(3)
    expect(value.savedTokens).toBeGreaterThan(0)
    expect(value.foldId).toMatch(/^[0-9a-f]{8}$/u)
    const events = session.snapshotEvents()
    expect(events.length).toBe(eventsBefore + 4)
    const records = deriveFoldRecords(events)
    expect(records).toHaveLength(1)
    expect(value.savedTokens).toBe(records[0]!.foldedTokens - records[0]!.summaryTokens)
    // The surface no longer carries the folded originals.
    const nodes = [...foldSurface(events).nodes]
    for (const record of records) {
      for (const seq of record.shadowedSeqs) expect(nodes).not.toContain(seq)
    }
  })

  it('rejects a too-short summary before touching the log', async () => {
    const session = plainSession('compress-short')
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: 'too short' }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('summary')
    expect(typeof value.hint).toBe('string')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('refuses a fold whose summary does not save tokens before touching the log', async () => {
    const session = Session.create(SessionId('compress-no-savings'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'a' },
      { kind: 'user', text: 'b' },
      { kind: 'assistant', text: 'c' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('not save')
    expect(typeof value.hint).toBe('string')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('rejects a summary without an Open objectives line before touching the log', async () => {
    const session = plainSession('compress-no-objectives')
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, {
      summary: [
        'Topic: fold feature',
        'Decisions and constraints: a detailed summary with plenty of characters and paths',
        'Files and line numbers: src/fold.ts:1',
        'Commands and ids: none',
        'Open questions and dead ends: none',
      ].join('\n'),
    }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('Open objectives')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('rejects a summary missing a required section before touching the log', async () => {
    const session = plainSession('compress-missing-section')
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, {
      summary: SUMMARY.replace('Commands and ids: none\n', ''),
    }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('Commands and ids')
    expect(typeof value.hint).toBe('string')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('rejects a summary without a non-empty Topic line before touching the log', async () => {
    const session = plainSession('compress-missing-topic')
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, {
      summary: SUMMARY.replace('Topic: fold feature\n', ''),
    }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('Topic')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('carries folded human user messages verbatim in the checkpoint', async () => {
    const session = bigSession('compress-preserve-user')
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(true)
    const checkpoint = session.snapshotEvents().find(event =>
      event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
    expect(checkpoint).toBeDefined()
    const text = checkpoint!.type === 'user/message'
      ? checkpoint!.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : ''
    expect(text).toContain('second user message')
    expect(text).toContain('Open objectives: ship the fold feature.')
    expect(text).not.toContain('first user message stays visible')
  })

  it('preserves workspace instructions and ignores generated user-role notices', async () => {
    const session = Session.create(SessionId('compress-preserve-sources'))
    addTurn(session, 1, [
      { kind: 'user', text: 'pinned first user' },
      { kind: 'assistant', text: 'old assistant body to fold away '.repeat(12) },
    ])
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'generated fold reminder that must not be preserved' }],
      source: { kind: 'context-fold' } as never,
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'repo rule: never publish without maintainer review' }],
      source: { kind: 'agent-instructions' } as never,
    }), { surfaceOp: 'append' })
    addTurn(session, 2, [
      { kind: 'assistant', text: 'second old assistant body to fold away '.repeat(12) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(true)
    const checkpoint = session.snapshotEvents().find(event =>
      event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
    expect(checkpoint).toBeDefined()
    const text = checkpoint!.type === 'user/message'
      ? checkpoint!.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : ''
    expect(text).toContain('repo rule: never publish without maintainer review')
    expect(text).not.toContain('generated fold reminder that must not be preserved')
  })

  it('carries preserved user messages through a later fold', async () => {
    const session = Session.create(SessionId('compress-refold-preserve'))
    addTurn(session, 1, [
      { kind: 'user', text: 'pinned request' },
      { kind: 'assistant', text: 'old assistant answer with plenty of body text to fold '.repeat(20) },
      { kind: 'user', text: 'KEEP: never release without maintainer review' },
      { kind: 'assistant', text: 'more old assistant answer body to fold away '.repeat(20) },
      { kind: 'user', text: 'recent request' },
      { kind: 'assistant', text: 'recent answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    addTurn(session, 2, [
      { kind: 'user', text: 'NEW: include the Windows test package' },
      { kind: 'assistant', text: 'new assistant answer with enough body text to fold '.repeat(20) },
      { kind: 'user', text: 'latest request' },
      { kind: 'assistant', text: 'latest answer' },
    ])
    const second = valueOf(await call(session, {
      summary: [
        'Topic: Windows test build',
        'Decisions and constraints: second fold',
        'Files and line numbers: none',
        'Commands and ids: none',
        'Open questions and dead ends: none',
        'Open objectives: ship the Windows test build.',
      ].join('\n'),
    }))
    expect(second.ok).toBe(true)
    const checkpoints = session.snapshotEvents().filter(event =>
      event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
    const last = checkpoints.at(-1)
    expect(last).toBeDefined()
    const text = last!.type === 'user/message'
      ? last!.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : ''
    expect(text).toContain('KEEP: never release without maintainer review')
    expect(text).toContain('NEW: include the Windows test package')
  })

  it('deduplicates identical preserved user content across different seqs', async () => {
    const session = Session.create(SessionId('compress-dedup-user'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'Exact duplicate instruction: keep this once.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'Exact duplicate instruction: keep this once.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text.match(/Exact duplicate instruction: keep this once\./g)).toHaveLength(1)
  })

  it('keeps one preserved header and one copy of duplicate user text across folds', async () => {
    const session = Session.create(SessionId('compress-dedup-refold'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'Carry once: never release without maintainer review.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    addTurn(session, 2, [
      { kind: 'user', text: 'Carry once: never release without maintainer review.' },
      { kind: 'assistant', text: 'new assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'latest request' },
      { kind: 'assistant', text: 'latest answer' },
    ])
    const second = valueOf(await call(session, {
      summary: [
        'Topic: duplicate carry test',
        'Decisions and constraints: second fold',
        'Files and line numbers: none',
        'Commands and ids: none',
        'Open questions and dead ends: none',
        'Open objectives: keep the instruction once.',
      ].join('\n'),
    }))
    expect(second.ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text.match(/Preserved verbatim from folded history/g)).toHaveLength(1)
    expect(text.match(/Carry once: never release without maintainer review\./g)).toHaveLength(1)
  })

  it('keeps the latest workspace instructions per source and keeps other unchanged sources', async () => {
    const session = Session.create(SessionId('compress-latest-workspace'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
    ])
    appendWorkspace(session, workspaceReminder([
      { path: 'DSH/dsh-fork/AGENTS.md', content: 'ROOT_VERSION_ONE' },
      { path: 'DSH/dsh-fork/packages/client/AGENTS.md', content: 'CLIENT_STABLE' },
    ]), [
      { action: 'set', path: 'DSH/dsh-fork/AGENTS.md' },
      { action: 'set', path: 'DSH/dsh-fork/packages/client/AGENTS.md' },
    ])
    appendWorkspace(session, [
      '<system-reminder>',
      'Updated instructions from: DSH/dsh-fork/AGENTS.md',
      '',
      'This file changed after it was loaded. Use the following content instead of the previously loaded instructions from this file.',
      '',
      'ROOT_VERSION_TWO',
      '</system-reminder>',
    ].join('\n'), [
      { action: 'replace', path: 'DSH/dsh-fork/AGENTS.md' },
    ])
    addTurn(session, 2, [
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text).toContain('ROOT_VERSION_TWO')
    expect(text).not.toContain('ROOT_VERSION_ONE')
    expect(text).toContain('CLIENT_STABLE')
  })

  it('replaces an inherited workspace source with its latest version on a later fold', async () => {
    const session = Session.create(SessionId('compress-latest-workspace-inherited'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
    ])
    appendWorkspace(session, workspaceReminder([
      { path: 'WS/AGENTS.md', content: 'WORKSPACE_VERSION_ONE' },
    ]), [
      { action: 'set', path: 'WS/AGENTS.md' },
    ])
    addTurn(session, 2, [
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    appendWorkspace(session, workspaceReminder([
      { path: 'WS/AGENTS.md', content: 'WORKSPACE_VERSION_TWO' },
    ]), [
      { action: 'set', path: 'WS/AGENTS.md' },
    ])
    addTurn(session, 3, [
      { kind: 'user', text: 'latest request' },
      { kind: 'assistant', text: 'latest answer' },
    ])
    const second = valueOf(await call(session, {
      summary: [
        'Topic: inherited workspace replacement',
        'Decisions and constraints: second fold',
        'Files and line numbers: none',
        'Commands and ids: none',
        'Open questions and dead ends: none',
        'Open objectives: keep the latest workspace version.',
      ].join('\n'),
    }))
    expect(second.ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text).toContain('WORKSPACE_VERSION_TWO')
    expect(text).not.toContain('WORKSPACE_VERSION_ONE')
  })

  it('keeps a workspace removal notice and drops the superseded instructions', async () => {
    const session = Session.create(SessionId('compress-workspace-remove'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
    ])
    appendWorkspace(session, workspaceReminder([
      { path: 'WS/REMOVED.md', content: 'REMOVED_FILE_INSTRUCTIONS' },
    ]), [
      { action: 'set', path: 'WS/REMOVED.md' },
    ])
    appendWorkspace(session, [
      '<system-reminder>',
      'Instructions removed: WS/REMOVED.md',
      '',
      'The previously loaded instructions from this file no longer apply.',
      '</system-reminder>',
    ].join('\n'), [
      { action: 'remove', path: 'WS/REMOVED.md' },
    ])
    addTurn(session, 2, [
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text).toContain('Instructions removed: WS/REMOVED.md')
    expect(text).not.toContain('REMOVED_FILE_INSTRUCTIONS')
  })

  it('preserves workspace instructions verbatim when source metadata does not match the rendered sections', async () => {
    const session = Session.create(SessionId('compress-workspace-fallback'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
    ])
    appendWorkspace(session, [
      '<system-reminder>',
      'UNPARSED SAFETY INSTRUCTION: never drop this.',
      '</system-reminder>',
    ].join('\n'), [
      { action: 'set', path: 'WS/AGENTS.md' },
    ])
    addTurn(session, 2, [
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    expect(lastCheckpointText(session)).toContain('UNPARSED SAFETY INSTRUCTION: never drop this.')
  })

  it('deduplicates exact duplicate opaque workspace instruction text across seqs', async () => {
    const session = Session.create(SessionId('compress-dedup-workspace'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
    ])
    appendWorkspace(session, '<system-reminder>\nOPAQUE_WORKSPACE_RULE: keep once.\n</system-reminder>', [])
    appendWorkspace(session, '<system-reminder>\nOPAQUE_WORKSPACE_RULE: keep once.\n</system-reminder>', [])
    addTurn(session, 2, [
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text.match(/OPAQUE_WORKSPACE_RULE: keep once\./g)).toHaveLength(1)
  })

  it('omits only exact pure acknowledgements while keeping requests and status updates', async () => {
    const session = Session.create(SessionId('compress-ack-filter'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'Looks good. Approved.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'Please fix it.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'Looks good. Approved, but add tests.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'This session is now on v2.4.57.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'If everything looks correct, please release it.' },
      { kind: 'assistant', text: 'old assistant body with plenty of content to fold '.repeat(12) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    const text = lastCheckpointText(session)
    expect(text).not.toContain('Looks good. Approved.')
    expect(text).toContain('Please fix it.')
    expect(text).toContain('Looks good. Approved, but add tests.')
    expect(text).toContain('This session is now on v2.4.57.')
    expect(text).toContain('If everything looks correct, please release it.')
  })

  it('returns guidance when the foldable range is under the minimum', async () => {
    const session = Session.create(SessionId('compress-small'))
    addTurn(session, 1, [
      { kind: 'user', text: 'hi' },
      { kind: 'assistant', text: 'hello' },
      { kind: 'user', text: 'again' },
      { kind: 'assistant', text: 'bye' },
    ])
    const { call } = await mounted({ ...CONFIG, minFoldChars: 100000 })
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('chars')
    expect(value.hint).toContain('acp_status')
  })

  it('fails as a tool error when no agent session rides the execution', async () => {
    const { call } = await mounted()
    const result = await call(undefined, { summary: SUMMARY })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('agent')
  })

  it('renders a markdown confirmation carrying the saved tokens', async () => {
    const session = bigSession('compress-render')
    const { ctx, call } = await mounted()
    const result = await call(session, { summary: SUMMARY })
    const value = valueOf(result)
    const definition = [...ctx.tools.definitions()].find(tool => tool.name === 'compress')
    expect(definition).toBeDefined()
    const content = definition!.output.render({ summary: SUMMARY }, value as never)
    const text = JSON.stringify(content)
    expect(value.ok).toBe(true)
    expect(text).toContain('Folded')
    expect(text).toContain(String(value.savedTokens))
    expect(text).toContain('decompress')
  })

  it('folds an explicit startSeq/endSeq range while leaving older and newer messages visible', async () => {
    const session = Session.create(SessionId('compress-range'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'older assistant answer '.repeat(20) },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'second big answer '.repeat(30) },
      { kind: 'user', text: 'third user message' },
      { kind: 'assistant', text: 'third big answer '.repeat(30) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const nodes = [...foldSurface(session.snapshotEvents()).nodes]
    const { call } = await mounted()
    const value = valueOf(await call(session, {
      summary: SUMMARY,
      startSeq: Number(nodes[2]),
      endSeq: Number(nodes[5]),
    }))
    expect(value.ok).toBe(true)
    expect(value.folded).toBe(4)
    const after = [...foldSurface(session.snapshotEvents()).nodes]
    expect(after).toContain(nodes[1])
    expect(after).toContain(nodes[6])
    expect(after).toContain(nodes[7])
    for (const seq of nodes.slice(2, 6)) expect(after).not.toContain(seq)
  })

  it('refuses incomplete, keepLast-combined, and protected explicit ranges without writing', async () => {
    const session = bigSession('compress-range-refusals')
    const eventsBefore = session.snapshotEvents().length
    const nodes = [...foldSurface(session.snapshotEvents()).nodes]
    const { call } = await mounted()
    const incomplete = valueOf(await call(session, { summary: SUMMARY, startSeq: Number(nodes[2]) }))
    expect(incomplete.ok).toBe(false)
    expect(incomplete.reason).toContain('startSeq and endSeq')
    const combined = valueOf(await call(session, {
      summary: SUMMARY,
      keepLast: 2,
      startSeq: Number(nodes[2]),
      endSeq: Number(nodes[4]),
    }))
    expect(combined.ok).toBe(false)
    expect(combined.reason).toContain('keepLast')
    const protectedRange = valueOf(await call(session, {
      summary: SUMMARY,
      startSeq: Number(nodes[0]),
      endSeq: Number(nodes[2]),
    }))
    expect(protectedRange.ok).toBe(false)
    expect((protectedRange.reason ?? '').toLowerCase()).toContain('protected')
    expect(typeof protectedRange.hint).toBe('string')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('keeps the description byte-stable (cache anchor)', async () => {
    const { ctx } = await mounted()
    const definition = [...ctx.tools.definitions()].find(tool => tool.name === 'compress')
    expect(definition?.description).toBe(COMPRESS_DESCRIPTION)
    expect(COMPRESS_DESCRIPTION).toMatchInlineSnapshot(
      '"Fold consumed conversation history into a compact structured summary to free context. Call this when older conversation is no longer needed verbatim - compress by need, not by percentage. Write the summary yourself with these required lines: Topic: <one-line subject>, Decisions and constraints:, Files and line numbers:, Commands and ids:, Open questions and dead ends:, and Open objectives: <what remains>. Preserve full file paths with line numbers, commands, ids, decisions, and verbatim user quotes labeled as history; drop dead-end exploration but keep its lesson in one line. By default the summary replaces everything older than the protected recent tail (keepLast) and keeps the first user message visible; pass startSeq and endSeq instead to fold an explicit contiguous visible range (seqs from search_context hits or acp_status fold ranges). A fold whose summary would not save tokens is refused. Folding is reversible: decompress reads originals back into the tool result (read-only) and search_context finds them; an empty search_context query lists the fold ledger. One compress call per batch; make it count."',
    )
  })
})
