/**
 * Streamable HTTP session-expiry recovery: when a server forgets its session
 * (HTTP 404, or HTTP 400 naming the session), the supervisor reconnects and
 * replays the refused tool call once on the replacement generation.
 */
// fork(upstream-port): tests of the session-expiry recovery adapted to this base's supervisor (#8938, 2.4.39).

import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import type { Config } from '@deepseek-ai/dsh-mcp-client'

const { mockConnect, mockClose, mockListTools, mockCallTool, MockClient, instances } = vi.hoisted(() => {
  const mockConnect = vi.fn<() => Promise<void>>()
  const mockClose = vi.fn<() => Promise<void>>()
  const mockListTools = vi.fn<() => Promise<unknown>>()
  const mockCallTool = vi.fn<() => Promise<unknown>>()
  class MockClient {
    transport: { sessionId?: string } | undefined = { sessionId: 'sess-1' }
    onclose: (() => void) | undefined
    onerror: ((error: Error) => void) | undefined
    connect = mockConnect
    close = mockClose
    ping = vi.fn(async () => ({}))
    getServerCapabilities = () => ({ tools: {} })
    getInstructions(): string | undefined { return undefined }
    listResources = async () => ({ resources: [] })
    listTools = mockListTools
    callTool = mockCallTool
    constructor() {
      instances.push(this)
    }
  }
  const instances: MockClient[] = []
  return { mockConnect, mockClose, mockListTools, mockCallTool, MockClient, instances }
})

vi.mock('@modelcontextprotocol/client', async importOriginal => ({
  ...await importOriginal<typeof import('@modelcontextprotocol/client')>(),
  Client: MockClient,
  StreamableHTTPClientTransport: vi.fn(function () { return { close: () => Promise.resolve(), sessionId: 'sess-http' } }),
}))

import { resolveReconnectPolicy, startConnection } from '@deepseek-ai/dsh-mcp-client/src/connection.ts'

async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  return ctx
}

describe('Streamable HTTP session-expiry recovery', () => {
  beforeEach(() => {
    instances.length = 0
    mockConnect.mockReset().mockResolvedValue(undefined)
    mockClose.mockReset().mockImplementation(async () => {
      const target = instances.at(-1)
      target?.onclose?.()
    })
    mockListTools.mockReset().mockResolvedValue({
      tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }],
    })
    mockCallTool.mockReset()
  })

  it('reconnects after HTTP 404 session rejection and replays the refused tool call once', async () => {
    const ctx = await mountRegistry()
    const config: Config = {
      serverName: 'remote',
      transport: 'streamable-http',
      url: 'http://127.0.0.1:9999/mcp',
      headers: {},
      failOnStartupError: false,
      toolCallTimeoutMs: 5_000,
    }
    const handle = startConnection(ctx, config, resolveReconnectPolicy({ initialDelayMs: 10, maxDelayMs: 50, maxAttempts: 3 }, 'reconnect'))
    try {
      await handle.ready
      expect(instances).toHaveLength(1)
      const first = instances[0]!
      const expiredErr = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Session not found', { status: 404, statusText: 'Not Found' })
      mockCallTool
        .mockImplementationOnce(async () => {
          first.onerror?.(expiredErr)
          throw expiredErr
        })
        .mockResolvedValueOnce({ content: [{ type: 'text', text: 'replayed-ok' }] })

      const result = await executeToolFixture(ctx, {
        callId: ToolCallId('call-expiry'),
        name: 'mcp__remote__echo',
        arguments: '{}',
        signal: new AbortController().signal,
      })
      expect(result.isError).toBe(false)
      expect(result.content).toEqual([{ type: 'text', text: 'replayed-ok' }])
      expect(instances).toHaveLength(2)
      expect(mockCallTool).toHaveBeenCalledTimes(2)
    } finally {
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('treats HTTP 400 mentioning session as expired, but ignores unrelated HTTP 400', async () => {
    const ctx = await mountRegistry()
    const config: Config = {
      serverName: 'remote400',
      transport: 'streamable-http',
      url: 'http://127.0.0.1:9999/mcp',
      headers: {},
      failOnStartupError: false,
      toolCallTimeoutMs: 5_000,
    }
    const handle = startConnection(ctx, config, resolveReconnectPolicy({ initialDelayMs: 10, maxDelayMs: 50, maxAttempts: 3 }, 'reconnect'))
    try {
      await handle.ready
      const first = instances[0]!
      const badArgs = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Bad request', { status: 400, statusText: 'Bad Request', text: 'invalid JSON body' })
      mockCallTool.mockImplementationOnce(async () => {
        first.onerror?.(badArgs)
        throw badArgs
      })
      const failed = await executeToolFixture(ctx, {
        callId: ToolCallId('call-400-other'),
        name: 'mcp__remote400__echo',
        arguments: '{}',
        signal: new AbortController().signal,
      })
      expect(failed.isError).toBe(true)
      expect(instances).toHaveLength(1)

      const session400 = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Bad request', { status: 400, statusText: 'Bad Request', text: 'Server not initialized for session' })
      mockCallTool
        .mockImplementationOnce(async () => {
          first.onerror?.(session400)
          throw session400
        })
        .mockResolvedValueOnce({ content: [{ type: 'text', text: 'recovered-400' }] })
      const ok = await executeToolFixture(ctx, {
        callId: ToolCallId('call-400-session'),
        name: 'mcp__remote400__echo',
        arguments: '{}',
        signal: new AbortController().signal,
      })
      expect(ok.isError).toBe(false)
      expect(ok.content).toEqual([{ type: 'text', text: 'recovered-400' }])
      expect(instances).toHaveLength(2)
    } finally {
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  })
})
