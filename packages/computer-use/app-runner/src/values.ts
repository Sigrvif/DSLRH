/**
 * The members a driver's payload is read with: every reader refuses what it
 * was not promised, and names the part that was wrong. The Windows protocol
 * and the web page outline both parse through these.
 * @module
 */

/**
 * Reads one member that must be there at all.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's value, whatever it is.
 */
export function fieldOf(record: Record<string, unknown>, name: string, what: string): unknown {
  if (!(name in record)) throw new Error(`the ${what} carries no ${name}`)
  return record[name]
}

/**
 * Reads one member that must be a record.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's record.
 */
export function recordAt(record: Record<string, unknown>, name: string, what: string): Record<string, unknown> {
  const value: unknown = fieldOf(record, name, what)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`the ${what} carries no ${name} object`)
  return value as Record<string, unknown>
}

/**
 * Reads one member that must be an array.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's array.
 */
export function arrayAt(record: Record<string, unknown>, name: string, what: string): readonly unknown[] {
  const value: unknown = fieldOf(record, name, what)
  if (!Array.isArray(value)) throw new Error(`the ${what} carries no ${name} list`)
  return value
}

/**
 * Reads one member that must be text.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's text.
 */
export function stringAt(record: Record<string, unknown>, name: string, what: string): string {
  const value: unknown = fieldOf(record, name, what)
  if (typeof value !== 'string') throw new Error(`the ${what} carries a ${name} that is not a text`)
  return value
}

/**
 * Reads one member that must be a finite number.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's number.
 */
export function numberAt(record: Record<string, unknown>, name: string, what: string): number {
  const value: unknown = fieldOf(record, name, what)
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`the ${what} carries a ${name} that is not a number`)
  return value
}

/**
 * Reads one member that must be a boolean.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's truth.
 */
export function booleanAt(record: Record<string, unknown>, name: string, what: string): boolean {
  const value: unknown = fieldOf(record, name, what)
  if (typeof value !== 'boolean') throw new Error(`the ${what} carries a ${name} that is not a truth`)
  return value
}
