// @vitest-environment jsdom
/** fork(context-editor): replacements present at the position of their cited originals. */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SessionEventLikeEntry, SessionLiveEventEntry,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationNodeDefinition, ConversationNodeDefinitionInput, ConversationViewDefinition,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { ConversationNodeAssembler, inspectRequestPrompt } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { inspectSystemPrompt } from '../../ui-conversation/src/client/contract/system-prompt.ts'
import { chatViewDefinition } from '../src/client/conversation-nodes/chat-snapshot-builder.ts'
import { registerConversationNodes } from '../src/client/conversation-nodes/register.ts'
import type { ChatNode } from '../src/client/contract/chat-nodes.ts'

const DEFINITIONS: ConversationNodeDefinition[] = []
let fallback: ConversationNodeDefinition | undefined

/** Mirror the real registry's resolve: table-form match inputs become functions. */
function resolveDefinition(input: ConversationNodeDefinitionInput): ConversationNodeDefinition {
  if (typeof input.match === 'function') return input as ConversationNodeDefinition
  const table = new Map(Object.entries(input.match))
  const resolved: ConversationNodeDefinition = {
    ...input,
    match: event => table.get(event.type)?.call(resolved, event) ?? null,
  }
  return resolved
}

/** The uiConversation surface registerConversationNodes touches; the real Context is assignable to it. */
interface RegistrationContext {
  readonly uiConversation: {
    readonly events: {
      register: (definition: ConversationNodeDefinitionInput) => () => void
      registerFallback: (definition: ConversationNodeDefinitionInput) => () => void
    }
    readonly views: { readonly register: (definition: ConversationViewDefinition) => () => void }
    readonly groups: { readonly register: (definition: never) => () => void }
    readonly inspectRequestPrompt: typeof inspectRequestPrompt
    readonly inspectSystemPrompt: typeof inspectSystemPrompt
  }
}

const registrationContext: RegistrationContext = {
  uiConversation: {
    events: {
      register: (definition) => {
        DEFINITIONS.push(resolveDefinition(definition))
        return () => {}
      },
      registerFallback: (definition) => {
        fallback = resolveDefinition(definition)
        return () => {}
      },
    },
    views: {
      register: () => () => {},
    },
    groups: {
      register: () => () => {},
    },
    inspectRequestPrompt,
    inspectSystemPrompt,
  },
}

registerConversationNodes(registrationContext as Context)

class TestEventDefinitions {
  entries(): readonly ConversationNodeDefinition[] {
    return DEFINITIONS
  }

  fallbackEntry(): ConversationNodeDefinition | undefined {
    return fallback
  }
}

class TestViewDefinitions {
  entries(): readonly ConversationViewDefinition[] {
    return [chatViewDefinition]
  }
}

/** The structural shape every durable test event shares; SessionEvent is assignable to it. */
interface TestEvent {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: readonly number[]
}

function at(seq: number, type: string, data: unknown, extra: Omit<TestEvent, 'seq' | 'time' | 'type' | 'data'> = {}): SessionLiveEventEntry {
  const event: TestEvent = { seq, time: 1_700_000_000_000 + seq, type, data, ...extra }
  return { type: 'event', event: event as SessionEvent }
}

function userMessage(text: string): Record<string, unknown> {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function assistantMessage(text: string): Record<string, unknown> {
  return {
    turn: 1,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant', content: [{ type: 'text', text }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    }),
  }
}

function toolCall(name: string): Record<string, unknown> {
  return {
    turn: 1, step: 1, callId: 'call-1', name, arguments: '{}',
  }
}

function toolResult(text: string): Record<string, unknown> {
  return {
    turn: 1, step: 1,
    message: createToolResultMessage({
      callId: ToolCallId('call-1'),
      content: [{ type: 'text', text }],
      isError: false,
    }),
  }
}

/** Assemble the loaded window through the real Chat Definitions and builder. */
function chatNodes(events: readonly SessionEventLikeEntry[]): {
  readonly order: readonly string[]
  readonly byKey: ReadonlyMap<string, ChatNode>
} {
  const value = new ConversationNodeAssembler(new TestEventDefinitions(), new TestViewDefinitions())
  value.replaceWindow(events, false)
  value.activateTarget('chat')
  value.flush()
  const snapshot = value.get('chat')
  if (snapshot === undefined) throw new Error('chat view was not registered')
  const byKey = new Map<string, ChatNode>()
  for (const key of snapshot.order) {
    const node = snapshot.nodes.get(key) as ChatNode | undefined
    if (node !== undefined && node.visibility === 'visible') byKey.set(key, node)
  }
  return { order: [...byKey.keys()], byKey }
}

/** One closed exchange whose prompt was edited after the turn ended (seq 8 cites 3). */
function editedPromptWindow(mode: 'edited' | 'excluded'): SessionEventLikeEntry[] {
  return [
    at(1, 'turn/start', { turn: 1 }),
    at(2, 'step/start', { turn: 1, step: 1 }),
    at(3, 'user/message', userMessage('question'), { surfaceOp: 'append' }),
    at(4, 'assistant/message', assistantMessage('answer'), { surfaceOp: 'append' }),
    at(5, 'step/end', { turn: 1, step: 1 }),
    at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    at(7, 'user/message', {
      ...userMessage(mode === 'excluded' ? '' : 'edited question'),
      contextEdit: { mode },
    }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] }),
  ]
}

describe('fork(context-editor) chat anchors', () => {
  it('anchors an edited prompt at its original position, inside its exchange', () => {
    const { order, byKey } = chatNodes(editedPromptWindow('edited'))
    const userKey = order.find(key => byKey.get(key)?.kind === 'user')
    const assistantKey = order.find(key => byKey.get(key)?.kind === 'assistant-step')
    expect(userKey).toBeDefined()
    expect(assistantKey).toBeDefined()
    const user = byKey.get(userKey!) as ChatNode<'user'>
    expect(user.data.content).toEqual([{ type: 'text', text: 'edited question' }])
    // The bubble sits where the original sat, not at the end of the log.
    expect(user.anchorSeq).toBe(3)
    expect(order.indexOf(userKey!)).toBeLessThan(order.indexOf(assistantKey!))
    expect(user.location).toMatchObject({ kind: 'step' })
    if (user.location.kind !== 'step') throw new Error(user.location.kind)
    expect(user.location.turn.turn).toBe(1)
    expect(user.location.step.step).toBe(1)
  })

  it('keeps an edited assistant answer at its own step position', () => {
    const events = [
      ...editedPromptWindow('edited').slice(0, 6),
      at(7, 'assistant/message', {
        ...assistantMessage('edited answer'),
        contextEdit: { mode: 'edited' },
      }, { surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4] }),
    ]
    const { order, byKey } = chatNodes(events)
    const assistant = order.map(key => byKey.get(key)).find(node => node?.kind === 'assistant-step') as ChatNode<'assistant-step'>
    expect(assistant).toBeDefined()
    expect(assistant.data.blocks).toEqual([{ kind: 'text', text: 'edited answer' }])
    // The settled answer keeps its in-step seq as the presentation anchor.
    expect(assistant.data.finalNode?.seq).toBe(4)
    expect(assistant.anchorSeq).toBe(4)
  })

  it('renders an edited tool result in its tool row', () => {
    const events = [
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'user/message', userMessage('question'), { surfaceOp: 'append' }),
      at(4, 'assistant/message', {
        ...assistantMessage('working'),
        message: {
          ...createMessage({
            role: 'assistant',
            content: [
              { type: 'text', text: 'working' },
              { type: 'tool-call', id: ToolCallId('call-1'), name: 'read', arguments: '{}' },
            ],
            source: { kind: 'model', provider: 'test', model: 'test' },
          }),
        },
      }, { surfaceOp: 'append' }),
      at(5, 'tool/call', toolCall('read')),
      at(6, 'tool/result', toolResult('file body'), { surfaceOp: 'append' }),
      at(7, 'step/end', { turn: 1, step: 1 }),
      at(8, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      at(9, 'tool/result', {
        ...toolResult('edited file body'),
        contextEdit: { mode: 'edited' },
      }, { surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 }, sourceEventSeqs: [6] }),
    ]
    const { order, byKey } = chatNodes(events)
    const tool = order.map(key => byKey.get(key)).find(node => node?.kind === 'tool-call')
    expect(tool).toBeDefined()
    const root = tool!.data.root
    if (!('kind' in root) || root.kind !== 'tool-result') {
      throw new Error(`tool row did not settle to its result: ${JSON.stringify(root)}`)
    }
    expect(root.callId).toBe('call-1')
    const texts = root.content
      .map(block => (block as { text?: string }).text)
      .filter((text): text is string => text !== undefined)
    expect(texts.join('')).toContain('edited file body')
    // The settled row keeps its call position.
    expect(tool!.anchorSeq).toBe(5)
  })

  it('folds an excluded prompt away from the timeline', () => {
    const { byKey } = chatNodes(editedPromptWindow('excluded'))
    const kinds = [...byKey.values()].map(node => node.kind)
    expect(kinds).not.toContain('user')
  })
})
