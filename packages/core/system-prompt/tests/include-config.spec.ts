/** The identity, runtime-context, persona, and tool-order settings apply from volatile configuration. */

import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { renderPrompt, TOOL_ORDER_REST } from '@deepseek-ai/dsh-system-prompt'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

const IDENTITY = 'You are an AI agent powered by DSLRH.'

function tool(name: string): ToolSchema {
  return { name, description: name, parameters: { type: 'object', properties: {} } }
}

async function boot(config: object = {}) {
  const ctx = new Context()
  const live = await liveConfig(ctx, SystemPrompt, config)
  return { ctx, live }
}

it('applies the identity switch live without remounting the service', async () => {
  const { ctx, live } = await boot()
  const before = live.fiber
  expect(renderPrompt(await ctx.systemPrompt.assemble())).toBe(IDENTITY)

  await live.update({ includeHarnessIdentity: false })
  expect(live.transitions).toEqual([])
  expect(live.entry.fiber === before).toBe(true)
  expect(renderPrompt(await ctx.systemPrompt.assemble())).toBe('')

  await live.update({ includeHarnessIdentity: true })
  expect(live.transitions).toEqual([])
  expect(live.entry.fiber === before).toBe(true)
  expect(renderPrompt(await ctx.systemPrompt.assemble())).toBe(IDENTITY)
  await ctx.fiber.dispose()
})

it('reads the runtime-context switch at each assembly and refresh while mounted', async () => {
  const { ctx, live } = await boot()
  const before = live.fiber
  ctx.systemPrompt.context({ name: 'optional', order: 1, text: 'optional fact' })
  ctx.systemPrompt.context({ name: 'required', order: 2, text: 'required fact', required: true })
  const accepted = await ctx.systemPrompt.assemble()
  expect(accepted.contexts.map(context => context.name)).toEqual(['optional', 'required'])

  await live.update({ includeRuntimeContext: false })
  expect(live.transitions).toEqual([])
  expect(live.entry.fiber === before).toBe(true)
  expect((await ctx.systemPrompt.assemble()).contexts.map(context => context.name)).toEqual(['required'])
  expect(ctx.systemPrompt.refreshContext(accepted).contexts.map(context => context.name)).toEqual(['required'])

  await live.update({ includeRuntimeContext: true })
  expect(live.transitions).toEqual([])
  expect(live.entry.fiber === before).toBe(true)
  expect((await ctx.systemPrompt.assemble()).contexts.map(context => context.name)).toEqual(['optional', 'required'])
  await ctx.fiber.dispose()
})

it('applies persona and tool-order edits live and keeps the running order on an invalid update', async () => {
  const { ctx, live } = await boot({ toolOrder: ['alpha', TOOL_ORDER_REST] })
  const before = live.fiber
  const tools = (): void => {
    ctx.systemPrompt.tools(() => ({ schemas: [tool('alpha'), tool('bravo')] }))
  }
  tools()
  expect((await ctx.systemPrompt.assemble()).tools.map(item => item.name)).toEqual(['alpha', 'bravo'])

  await live.update({ personaPrefix: 'Live persona.' })
  expect(live.transitions).toEqual([])
  expect(live.entry.fiber === before).toBe(true)
  expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain('Live persona.')

  await live.update({ toolOrder: ['bravo', TOOL_ORDER_REST, 'alpha'] })
  expect(live.transitions).toEqual([])
  expect(live.entry.fiber === before).toBe(true)
  expect((await ctx.systemPrompt.assemble()).tools.map(item => item.name)).toEqual(['bravo', 'alpha'])

  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  try {
    await live.update({ toolOrder: ['alpha', 'alpha', TOOL_ORDER_REST] })
    expect(live.transitions).toEqual([])
    expect(live.entry.fiber === before).toBe(true)
    expect((await ctx.systemPrompt.assemble()).tools.map(item => item.name)).toEqual(['bravo', 'alpha'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('toolOrder update ignored'))
  } finally {
    warn.mockRestore()
  }
  await ctx.fiber.dispose()
})
