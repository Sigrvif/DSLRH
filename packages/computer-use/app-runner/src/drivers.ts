/**
 * The drivers a build can create, chosen when the plugin mounts. A kind of
 * target is left out when nothing on this machine can run it, and the tools
 * then say so instead of failing.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config.ts'
import type { DriverTable } from './driver.ts'

/**
 * The drivers for this machine.
 * @param _ctx - host context, for the services a driver needs.
 * @param _config - plugin settings, read by a driver when it starts.
 * @returns the table of driver factories.
 */
export function driversFor(_ctx: Context, _config: Config): DriverTable {
  return {}
}
