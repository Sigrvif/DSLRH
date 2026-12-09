/** Typed wrapper over the mounted `contextEditor` remote (mount lives in remote.ts). */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CapturedRequest, ContextPreview, EditPreview, InsertEntry, OverridesRecord } from '@deepseek-ai/dsh-context-editor/types'

/** The subset of `ctx.remote.contextEditor` the view consumes (mock-friendly). */
export interface ContextEditorApi {
  preview(args: { sessionId: SessionId }): Promise<ContextPreview>
  // fork(context-editor): the edit remotes report queued edits (an open turn
  // defers them); pendingEdits reports the queue while it drains.
  editMessage(args: { sessionId: SessionId; targetSeq: number; text: string; blockIndex?: number }): Promise<EditPreview>
  excludeRange(args: { sessionId: SessionId; startSeq: number; endSeq: number }): Promise<EditPreview>
  excludeFrom(args: { sessionId: SessionId; startSeq: number }): Promise<EditPreview>
  restoreRange(args: { sessionId: SessionId; startSeq: number; endSeq: number }): Promise<EditPreview>
  expandCheckpoint(args: { sessionId: SessionId; checkpointSeq: number }): Promise<EditPreview>
  // fork(context-editor): put a restored compaction checkpoint back over its restored rows.
  refoldRange(args: { sessionId: SessionId; startSeq: number; endSeq: number; checkpointSeq: number }): Promise<EditPreview>
  // fork(context-editor): fabricate one entry after an existing row.
  insertMessage(args: { sessionId: SessionId; afterSeq: number; entry: InsertEntry }): Promise<EditPreview>
  pendingEdits(args: { sessionId: SessionId; reset?: boolean }): Promise<{ pending: number; errors: string[] }>
  createRecoveryBranch(args: { sessionId: SessionId; boundarySeq: number }): Promise<{ sessionId: SessionId }>
  condenseRange(args: { sessionId: SessionId; startSeq: number; endSeq: number; instruction?: string }): Promise<{ compactionId: string }>
  listRequests(args: { sessionId: SessionId; before?: number }): Promise<{
    entries: CapturedRequest[]
    hasMore: boolean
    captureDegraded: boolean
  }>
  getRequest(args: { sessionId: SessionId; seq: number }): Promise<CapturedRequest>
  setTools(args: { sessionId: SessionId; removedTools: string[]; toolEdits: OverridesRecord['toolEdits'] }): Promise<OverridesRecord>
  setParams(args: { sessionId: SessionId; params: OverridesRecord['params'] }): Promise<OverridesRecord>
  getOverrides(args: { sessionId: SessionId }): Promise<{ record: OverridesRecord | null; inheritedByForks: boolean }>
}
