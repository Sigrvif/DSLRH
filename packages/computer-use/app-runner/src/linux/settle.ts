/**
 * The wait after typing: a toolkit processes injected key events after the
 * seat has written them, so the tree read the instant an action returns can
 * still show the old value. The wait polls the tree for a bounded moment
 * until an editable element carries the typed text, then returns — it never
 * fails the action.
 * @module
 */

/** One node of a tree read, as far as the wait looks at it. */
export interface TypedNode {
  /** Whether the value can be typed into. */
  readonly editable?: boolean
  /** The text the node carries, when it publishes one. */
  readonly value?: string
}

/** How long a typed value gets to land in the tree before the action returns (ms). */
export const TYPE_SETTLE_MS = 800

/** How often the typed value is looked for while it settles (ms). */
export const TYPE_SETTLE_POLL_MS = 50

/** A pause of a few milliseconds. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Waits, bounded, until an editable element's value carries the typed text.
 * An empty text settles at once; a read that throws ends the wait (the action
 * it follows never fails on this); a value that never lands returns false.
 * @param read - one read of the target's nodes.
 * @param text - the text that was typed.
 * @param timeoutMs - how long to wait (ms).
 * @param pollMs - the pause between reads (ms).
 * @returns whether the typed text was seen before the wait ran out.
 */
export async function waitForTypedValue(
  read: () => Promise<readonly TypedNode[]>,
  text: string,
  timeoutMs: number = TYPE_SETTLE_MS,
  pollMs: number = TYPE_SETTLE_POLL_MS,
): Promise<boolean> {
  if (text.length === 0) return true
  const until = Date.now() + timeoutMs
  for (;;) {
    try {
      if ((await read()).some(node => node.editable === true && (node.value ?? '').includes(text))) return true
    } catch {
      return false
    }
    if (Date.now() >= until) return false
    await pause(pollMs)
  }
}
