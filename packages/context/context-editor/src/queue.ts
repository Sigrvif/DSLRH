/** Deferred context edits: operations that arrived while the session's turn was open.
 *
 * The Context tab is usable while a session runs; an edit admitted then would
 * otherwise fail its validation (`context-editor/busy`) and be lost. Instead the
 * remote queues the operation and this queue applies it — in request order — at
 * the first boundary where the session has no open turn, so the edit lands for
 * the next request. Queue state is process-local by design: it exists only for
 * a live running session, and an unloaded session drops its pending edits with
 * a reported failure. */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import { turnOpen } from './edits.ts'

/** One deferred edit application. */
type EditThunk = () => Promise<void>

/** How long after a session event the drain waits (lets the agent loop's synchronous tail settle). */
const DRAIN_DELAY_MS = 0

/**
 * Per-session FIFO of deferred context edits, drained on session events once
 * the session's turn has closed.
 */
export class ContextEditQueue {
  private readonly pending = new Map<string, EditThunk[]>()
  private readonly failures = new Map<string, string[]>()
  private readonly scheduled = new Set<string>()
  private readonly draining = new Set<string>()

  /**
   * Follow session lifecycle events so queued edits apply at the next request
   * boundary and die with their session.
   * @param ctx - the host context.
   */
  install(ctx: Context): void {
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      void event
      const id = String(session.id)
      if ((this.pending.get(id) ?? []).length === 0) return
      this.schedule(ctx, id)
    })
    ctx.on('session/disposed', (session: Session) => {
      const id = String(session.id)
      const ops = this.pending.get(id)
      if (ops === undefined || ops.length === 0) return
      this.pending.delete(id)
      this.report(id, `session '${id}' was unloaded with ${String(ops.length)} queued edit(s) pending; retry after resuming it`)
    })
  }

  /**
   * Queue one edit for the session's next request boundary.
   * @param sessionId - the edited session.
   * @param op - the whole edit operation, re-validated when it applies.
   * @returns the queue depth including this edit.
   */
  defer(sessionId: SessionId, op: EditThunk): number {
    const id = String(sessionId)
    const ops = this.pending.get(id) ?? []
    ops.push(op)
    this.pending.set(id, ops)
    return ops.length
  }

  /**
   * How many edits are waiting for the session's open turn to close.
   * @param sessionId - the edited session.
   * @returns the queue depth.
   */
  pendingCount(sessionId: SessionId): number {
    return (this.pending.get(String(sessionId)) ?? []).length
  }

  /**
   * Read the accumulated application failures of a session's queue.
   * @param sessionId - the edited session.
   * @param reset - clear the failures after reading (final reader wins; polling readers stay sticky).
   * @returns failure messages in application order.
   */
  drainFailures(sessionId: SessionId, reset: boolean): string[] {
    const id = String(sessionId)
    const errors = this.failures.get(id) ?? []
    if (reset) this.failures.delete(id)
    return errors
  }

  private report(id: string, message: string): void {
    this.failures.set(id, [...(this.failures.get(id) ?? []), message])
  }

  private schedule(ctx: Context, id: string): void {
    if (this.scheduled.has(id)) return
    this.scheduled.add(id)
    setTimeout(() => {
      this.scheduled.delete(id)
      // A drain only throws when the host is going away; per-edit failures are
      // captured above.
      void this.drain(ctx, id).catch(() => {})
    }, DRAIN_DELAY_MS)
  }

  private async drain(ctx: Context, id: string): Promise<void> {
    if (this.draining.has(id)) return
    this.draining.add(id)
    try {
      for (;;) {
        const ops = this.pending.get(id)
        const op = ops?.[0]
        if (ops === undefined || op === undefined) {
          if (ops !== undefined && ops.length === 0) this.pending.delete(id)
          return
        }
        const live = ctx.sessions.get(SessionId(id))
        if (live === undefined) {
          this.pending.delete(id)
          this.report(id, `session '${id}' is no longer live; its queued edit was dropped`)
          continue
        }
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        if (turnOpen(live.snapshotEvents())) return
        ops.shift()
        try {
          await op()
        } catch (error) {
          this.report(id, error instanceof Error ? error.message : String(error))
        }
      }
    } finally {
      this.draining.delete(id)
    }
  }
}
