// fork(resume-no-input): the resume wire face over the real AgentLoop — one
// no-input turn on an idle session, refused when unattached or busy.
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { createSessionTestRemote } from './test-remote.ts'

async function setup(script: unknown[] = [textResponse('done'), textResponse('continued')]) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  const adapter = new MockAdapter(script as never[])
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], adapter))
  const remote = await createSessionTestRemote(ctx, { defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }), cwd: '/workspace' })
  const agent = await ctx.agentLoop.create(SessionId('resume-host'), { provider: 'mock', model: 'mock' })
  return { ctx, remote, agent, adapter }
}

it('opens one no-input turn over the wire face', async () => {
  const { ctx, remote, agent, adapter } = await setup()
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'original task' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  expect(ctx.sessionProjections.snapshot(agent.session).values.conversationResume).not.toBeNull()
  expect((await remote.resume({ sessionId: agent.id })).ok).toBe(true)
  await agent.whenIdle()

  expect(adapter.requests).toHaveLength(2)
  // The resumed request extends the surface: the only user-kind message is
  // the original prompt, and the turn completes cleanly.
  expect(adapter.requests[1]!.messages.filter(message => message.role === 'user').map(message => message.content))
    .toEqual([[{ type: 'text', text: 'original task' }]])
  const events = agent.session.snapshotEvents()
  expect(events.filter(event => event.type === 'user/message' && event.data.source.kind === 'user')).toHaveLength(1)
  expect(events.filter(event => event.type === 'turn/end').map(event => event.data.reason.kind))
    .toEqual(['completed', 'completed'])
})

it('refuses an unattached session without side effects', async () => {
  const { remote, adapter } = await setup()
  const result = await remote.resume({ sessionId: SessionId('never-attached') })
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.code).toBe('session/not-found')
  expect(adapter.requests).toHaveLength(0)
})

it('refuses a busy agent', async () => {
  const { remote, agent, adapter } = await setup(['hang', textResponse('after stop')])
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang task' }], source: { kind: 'user' } }))
  // The hung step holds the turn open; the resume must refuse without waking.
  await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
  const busy = await remote.resume({ sessionId: agent.id })
  expect(busy.ok).toBe(false)
  if (!busy.ok) expect(busy.error.code).toBe('session/agent-busy')
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  await agent.whenIdle()
  expect(adapter.requests).toHaveLength(1)
})

it('resumes parked queued input after a Stop', async () => {
  const { remote, agent, adapter } = await setup(['hang', textResponse('queued reply')])
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hang task' }], source: { kind: 'user' } }))
  await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'parked task' }], source: { kind: 'user' } }))
  agent.cancel({ kind: 'user' }, { keepInbox: true })
  await agent.whenIdle()
  expect(agent.inbox.nextTurn).toHaveLength(1)

  expect((await remote.resume({ sessionId: agent.id })).ok).toBe(true)
  await agent.whenIdle()

  expect(adapter.requests).toHaveLength(2)
  expect(adapter.requests[1]!.messages.filter(message => message.role === 'user').map(message => message.content))
    .toEqual([[{ type: 'text', text: 'hang task' }], [{ type: 'text', text: 'parked task' }]])
})
