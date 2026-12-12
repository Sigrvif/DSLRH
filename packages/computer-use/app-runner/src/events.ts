/**
 * The event the Apps panel listens to.
 * @module
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A session's targets or its action log changed: one started or closed,
     * or an action was logged.
     * @mode emit
     * @param sessionId - the session whose targets or log changed.
     */
    'apps/changed'(sessionId: SessionId): void
  }
}

/** Name of the event that a session's targets or action log changed on. */
export const APPS_CHANGED = 'apps/changed'
