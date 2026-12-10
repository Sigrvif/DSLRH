/**
 * Free system memory. Linux reads `MemAvailable` from `/proc/meminfo`, which
 * counts reclaimable page cache — the honest "how much can a command take
 * before the system thrashes" figure. Every other platform uses `os.freemem`.
 *
 * fork(slr-unload): the fork targets local models sharing the machine with
 * the commands the model launches; nothing upstream reads system memory.
 * @module
 */

import { readFileSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'

/** One memory reading, in megabytes. */
export interface MemoryReading {
  /** Memory available to a new workload right now. */
  readonly freeMb: number
  /** Physically installed memory. */
  readonly totalMb: number
}

/** The seam tests inject a controlled reader through. */
export type MemoryReader = () => MemoryReading

const MEM_AVAILABLE_KB = /^MemAvailable:\s+(\d+) kB/m

function readProcMemAvailable(): number {
  try {
    const match = MEM_AVAILABLE_KB.exec(readFileSync('/proc/meminfo', 'utf8'))
    return match === null ? freemem() : Number(match[1]) * 1024
  } catch {
    return freemem()
  }
}

/**
 * The production reader: `/proc/meminfo` on Linux, `os.freemem` elsewhere.
 * @returns the current reading in megabytes.
 */
export function readSystemMemory(): MemoryReading {
  const free = process.platform === 'linux' ? readProcMemAvailable() : freemem()
  return { freeMb: free / 1024 ** 2, totalMb: totalmem() / 1024 ** 2 }
}
