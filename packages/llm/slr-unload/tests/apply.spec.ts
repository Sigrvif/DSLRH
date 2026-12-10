/** fork(slr-unload): the plugin mount — the service marker's presence and
 * disposal, the standing shaper's per-model strip, and a pipeline smoke run
 * with no SLR endpoint composed. */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { requestToolShapers } from '@deepseek-ai/dsh-agent-loop'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ToolSchema } from '@deepseek-ai/dsh-llm'
import { apply as applySlrUnload } from '../src/index.ts'
import type { Config } from '../src/config.ts'

/** Volatile getters over fixed values, in the shape the loader produces. */
function configWith(values: Partial<{
  enabled: boolean
  flagModels: string[]
}> = {}): Config {
  const enabled = values.enabled ?? true
  const flagModels = values.flagModels ?? []
  return {
    enabled: { get: () => enabled },
    gpuPatterns: { get: () => ['blender'] },
    skipPatterns: { get: () => ['watch'] },
    reserveMb: { get: () => 1536 },
    horizonMs: { get: () => 3000 },
    minGrowthMb: { get: () => 256 },
    osBaselineMb: { get: () => 6144 },
    busyWaitMs: { get: () => 10 },
    flagModels: { get: () => flagModels },
  }
}

/** The parameter keys of one tool schema (`properties` is schema-unknown). */
function paramKeys(tool: ToolSchema | undefined): readonly string[] {
  if (tool === undefined) return []
  const properties = tool.parameters.properties
  return typeof properties === 'object' && properties !== null ? Object.keys(properties) : []
}

const bashTool: ToolSchema = {
  name: 'bash',
  description: 'd',
  parameters: { type: 'object', properties: { command: { type: 'string' }, unload_model: { type: 'boolean' } } },
}
const otherTool: ToolSchema = { name: 'read_file', description: 'd', parameters: { type: 'object', properties: {} } }
const tools = [bashTool, otherTool] as NonNullable<GenerateOptions['tools']>

describe('the slr-unload plugin mount', () => {
  it('provides the modelUnload marker and withdraws it with the fiber', async () => {
    const ctx = new Context()
    applySlrUnload(ctx, configWith())
    expect(ctx.get('modelUnload')).toMatchObject({ slrUnload: true })
    await ctx.fiber.dispose()
    expect(ctx.get('modelUnload')).toBeUndefined()
  })

  it('shapes requests: the flag survives only for the configured models', async () => {
    const ctx = new Context()
    applySlrUnload(ctx, configWith({ flagModels: ['smart.gguf'] }))
    const shapers = requestToolShapers()
    expect(shapers).toHaveLength(1)
    const kept = shapers[0]!.tools(tools, { provider: 'slr-runtime', model: 'smart.gguf' })
    expect(paramKeys(kept[0])).toContain('unload_model')
    const stripped = shapers[0]!.tools(tools, { provider: 'slr-runtime', model: 'other.gguf' })
    expect(paramKeys(stripped[0])).not.toContain('unload_model')
    // Other tools pass through untouched, by reference.
    expect(stripped[1]).toBe(otherTool)
    await ctx.fiber.dispose()
    expect(requestToolShapers()).toHaveLength(0)
  })

  it('strips the flag from every request while disabled', async () => {
    const ctx = new Context()
    applySlrUnload(ctx, configWith({ enabled: false, flagModels: ['smart.gguf'] }))
    const stripped = requestToolShapers()[0]!.tools(tools, { provider: 'slr-runtime', model: 'smart.gguf' })
    expect(paramKeys(stripped[0])).not.toContain('unload_model')
    await ctx.fiber.dispose()
  })

  it('registers the listeners and runs a pipeline smoke call with no endpoint composed', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    applySlrUnload(ctx, configWith())
    ctx.tools.register(defineTool({
      name: 'bash',
      description: 'stub',
      parameters: { command: { type: 'string', required: true }, unload_model: { type: 'boolean' } },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { ran: { type: 'boolean', required: true } } },
        render: () => [{ type: 'text', text: 'ran' }],
      },
      async execute() { return { ran: true } },
    }))
    // No settings or llm service: the target resolution degrades to undefined
    // and the flagged call runs untouched.
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call' as const,
        id: ToolCallId('call-1'),
        name: 'bash',
        arguments: JSON.stringify({ command: 'echo hi', unload_model: true }),
      }],
      signal: new AbortController().signal,
    })
    expect(batch.additionalContexts).toEqual([])
    expect(batch.results).toHaveLength(1)
    expect(batch.results[0]?.result.isError).toBe(false)
    expect(requestToolShapers()).toHaveLength(1)
    expect(requestToolShapers()).toHaveLength(1)
    await ctx.fiber.dispose()
    expect(requestToolShapers()).toHaveLength(0)
  })
})
