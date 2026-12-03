/** Deferred workspace searches: every call stays pending until the spec settles it. */
// fork(upstream-port): the scripted search the Files tab search tests run against (2.4.39).

import { vi } from 'vitest'
import type { Mock } from 'vitest'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { WorkspaceFileSearchRequest, WorkspaceFileSearchResult } from '@deepseek-ai/dsh-api-workspace-files/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SearchWorkspace } from '../src/client/face.ts'

/** One search awaiting, or holding, the spec's answer. */
export interface PendingSearch {
  readonly sessionId: SessionId
  readonly request: WorkspaceFileSearchRequest
  readonly signal: AbortSignal
  readonly result: Promise<RemoteResult<WorkspaceFileSearchResult>>
  resolve(result: RemoteResult<WorkspaceFileSearchResult>): void
}

/** A search and whether the spec answered it. */
interface Call extends PendingSearch {
  settled: boolean
}

/** The scripted search: the mock the face receives, and the hand that settles it. */
export interface ScriptedSearch {
  readonly search: Mock<SearchWorkspace>
  /**
   * Settle the oldest unanswered call and let its store write land.
   * @param result - what the endpoint answers.
   */
  readonly settle: (result: RemoteResult<WorkspaceFileSearchResult>) => Promise<void>
  /** Queries of the calls not yet answered, oldest first. */
  readonly outstanding: () => readonly string[]
  /** The call made for a query; the debounce must have fired first. */
  readonly callFor: (query: string) => PendingSearch
  /** Answer every open call, so no test leaves a promise behind. */
  readonly dispose: () => Promise<void>
}

/**
 * Build a workspace search whose every call stays pending until the spec settles it.
 * @returns the scripted search.
 */
export function scriptedSearch(): ScriptedSearch {
  const calls: Call[] = []
  const search = vi.fn<SearchWorkspace>((sessionId, request, signal) => {
    const result = Promise.withResolvers<RemoteResult<WorkspaceFileSearchResult>>()
    calls.push({ sessionId, request, signal, result: result.promise, resolve: result.resolve, settled: false })
    return result.promise
  })
  const open = (): Call[] => calls.filter(call => !call.settled)
  const land = async (call: Call | undefined, result: RemoteResult<WorkspaceFileSearchResult>): Promise<void> => {
    if (call === undefined) throw new Error('no unanswered search to settle')
    call.settled = true
    call.resolve(result)
    await call.result
  }
  return {
    search,
    settle: result => land(open()[0], result),
    outstanding: () => open().map(call => call.request.query),
    callFor: (query) => {
      const call = calls.find(candidate => candidate.request.query === query)
      if (call === undefined) throw new Error(`no search was asked for "${query}"`)
      return call
    },
    dispose: async () => {
      const closed = new RemoteError('gateway/internal', 'fixture closed', {})
      await Promise.all(open().map(call => land(call, { ok: false, error: closed })))
    },
  }
}
