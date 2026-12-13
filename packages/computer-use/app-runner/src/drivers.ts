/**
 * The drivers a build can create, chosen when the plugin mounts. A kind of
 * target is left out when nothing on this machine can run it, and the tools
 * then say so instead of failing.
 * @module
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { linuxDrivers, runtimeRoot } from './linux/index.ts'
import { windowsDrivers } from './win/index.ts'
import type { Config, Compositor } from './config.ts'
import type { DriverTable } from './driver.ts'

/** Where the archive's compositor runtime is looked for when the settings name no path. */
function bundledRuntime(execPath: string): string | undefined {
  const guess = runtimeRoot(execPath)
  /* v8 ignore next 1 -- the wiring test runs beside a checkout, where no archive runtime sits. */
  return existsSync(guess) ? guess : undefined
}

/**
 * The desktop's size, as the settings spell it: `1280x800`.
 * @param screen - the size as the settings spell it.
 * @returns the width and height in pixels; the readable default when the spelling is unusable.
 */
export function screenSize(screen: string): { width: number; height: number } {
  const parts = screen.split('x').map(part => Number.parseInt(part, 10))
  const width = parts[0]
  const height = parts[1]
  return width !== undefined && height !== undefined && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width, height }
    : { width: 1280, height: 800 }
}

/**
 * The drivers for this machine.
 * @param ctx - host context, for the services a driver needs.
 * @param config - plugin settings, read by a driver when a desktop starts.
 * @returns the table of driver factories.
 */
export function driversFor(ctx: Context, config: Config): DriverTable {
  /* v8 ignore next 1 -- this machine is Linux; the Windows wiring runs on Windows. */
  if (process.platform === 'win32') return windowsDrivers({ home: join(resolveDshHome(), 'app-runner'), spawn: ctx.subprocess.spawn.bind(ctx.subprocess), log: (line) => { ctx.logger.warn(`app-runner: ${line}`) } })
  /* v8 ignore next 1 -- this machine is Linux; the empty table is the other platforms' wiring. */
  if (process.platform !== 'linux') return {}
  const compositor: Compositor = config.compositor.get()
  if (compositor === 'installed') return {}
  const configured = config.compositorPath.get()
  const runtime = configured.length > 0
    ? (existsSync(configured) ? configured : undefined)
    : bundledRuntime(process.execPath)
  return linuxDrivers({
    home: join(resolveDshHome(), 'app-runner'),
    size: screenSize(config.screen.get()),
    ...(runtime === undefined ? {} : { runtime }),
    ...(config.gpuDevice.get().length > 0 ? { gpu: config.gpuDevice.get() } : {}),
    spawn: ctx.subprocess.spawn.bind(ctx.subprocess),
    /* v8 ignore next 1 -- the wiring test's runtime starts no compositor that logs. */
    log: (line) => { ctx.logger.warn(`app-runner: ${line}`) },
  })
}
