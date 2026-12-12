/**
 * The one failure type of the app tools. Its message is written for the model:
 * it says what did not happen and what to do instead.
 * @module
 */

import type { Observation } from './types.ts'

/** Why an app operation did not happen. */
export type AppErrorCode =
  /** No target of the session has that name. */
  | 'unknown-app'
  /** The element number is outside what the model last saw. */
  | 'range'
  /** The app changed under the element number the model used. */
  | 'stale'
  /** The target's window is gone. */
  | 'gone'
  /** Nothing on this system can run programs or open pages the tools can drive. */
  | 'unavailable'
  /** The driver cannot do this operation. */
  | 'unsupported'
  /** The driver tried and failed. */
  | 'failed'

/** An app operation that did not happen. */
export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'AppError'
  }

  /**
   * The error a driver's failure is reported as; an {@link AppError} passes as it is.
   * @param error - what was thrown.
   * @param what - the action that did not happen, as the model reads it: `click in notepad`.
   * @returns the same error when it already is an {@link AppError}; otherwise a `failed` one that names the action.
   */
  static from(error: unknown, what: string): AppError {
    if (error instanceof AppError) return error
    const reason = error instanceof Error ? error.message : String(error)
    return new AppError('failed', `Could not ${what}: ${reason}`)
  }
}

/** The stale case carries the app's current state, so the model need not look again. */
export class StaleError extends AppError {
  constructor(readonly observation: Observation) {
    super('stale', 'The app changed since you last looked at it, so nothing was done. This is its current state:')
    this.name = 'StaleError'
  }
}

/**
 * What a failure says, with every failure inside an aggregate, for the log.
 * @param error - the failure to describe.
 * @returns its message; for an aggregate, the messages of everything inside it, joined by semicolons.
 */
export function reasons(error: unknown): string {
  if (error instanceof AggregateError) return error.errors.map(cause => reasons(cause)).join('; ')
  return error instanceof Error ? error.message : String(error)
}
