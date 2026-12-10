/** fork(context-editor): the override registry is a plain session-keyed lookup. */
import { describe, expect, it } from 'vitest'
import { lookupContextEditOverrides, registerContextEditOverrides, registerRequestToolShaper, requestToolShapers } from '../src/context-edit-registry.ts'
import type { GenerateOptions, LlmCallConfig } from '@deepseek-ai/dsh-llm'

describe('context-edit override registry', () => {
  it('registers, looks up, and clears per-session overrides', () => {
    expect(lookupContextEditOverrides('s1')).toBeUndefined()
    const overrides = { params: (config: LlmCallConfig) => config }
    registerContextEditOverrides('s1', overrides)
    expect(lookupContextEditOverrides('s1')).toBe(overrides)
    registerContextEditOverrides('s1', undefined)
    expect(lookupContextEditOverrides('s1')).toBeUndefined()
  })
})

// fork(slr-unload): the standing per-request shapers share the registry file.
describe('request tool shapers', () => {
  it('registers in order and disposes exactly its own registration', () => {
    expect(requestToolShapers()).toEqual([])
    type Shaper = (tools: NonNullable<GenerateOptions['tools']>, selection: { provider: string; model: string }) => NonNullable<GenerateOptions['tools']>
    const first: { tools: Shaper } = { tools: (tools: NonNullable<GenerateOptions['tools']>) => tools }
    const second: { tools: Shaper } = { tools: (tools: NonNullable<GenerateOptions['tools']>) => tools }
    const disposeFirst = registerRequestToolShaper(first)
    const disposeSecond = registerRequestToolShaper(second)
    expect(requestToolShapers()).toEqual([first, second])
    disposeFirst()
    expect(requestToolShapers()).toEqual([second])
    disposeSecond()
    expect(requestToolShapers()).toEqual([])
  })
})
