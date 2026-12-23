/**
 * @deepseek-ai/dsh-app-runner — the app tools: the model starts, reads and
 * drives programs and web pages where nothing it does covers the user's
 * screen or takes focus (fork addition; see FORK.md for the inventory and
 * the package README for the behavior contract).
 *
 * The host plugin owns the runner, the `appRunner` remote the Apps panel
 * calls, and the `apps/changed` event that tells the panel to reload. The
 * preset-scoped tool plugin (`@deepseek-ai/dsh-app-runner/tools`) registers
 * the seven `app_*` tools in the presets that want them.
 * @module @deepseek-ai/dsh-app-runner
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { Config } from './config.ts'
import type { DriverTable } from './driver.ts'
import { driversFor } from './drivers.ts'
import { reasons } from './error.ts'
import { APPS_CHANGED } from './events.ts'
import { join } from 'node:path'
import { AppRunner } from './runner.ts'
import { AppRunnerService } from './service.ts'
import { requestLauncherPort } from './web/index.ts'

/** Stable Cordis plugin name; the settings live under the same namespace. */
export const name = 'app-runner'

/** Required services: the spawner the desktops run under. */
export const inject = ['subprocess']

export { AppRunnerService } from './service.ts'
export { Config } from './config.ts'
export type * from './types.ts'

/**
 * Mount the host plugin: the runner, the remote, and the session cleanup.
 * @param ctx - host context.
 * @param config - plugin settings; every field is volatile and read per request.
 * @param drivers - the drivers this build can create; this machine's own when left out.
 */
export function apply(ctx: Context, config: Config, drivers: DriverTable = driversFor(ctx, config)): void {
  // Pages run in the bundled browser: when the settings keep them on, the
  // launcher's next start opens its browser with a debugging port and the
  // page driver's tabs join the user's own window. A home that cannot be
  // written keeps the driver's own headless browser instead.
  /* v8 ignore next 2 -- a home that cannot be written is a filesystem oddity; the message names the fallback. */
  if (config.browser.get() === 'bundled' && !requestLauncherPort(join(resolveDshHome(), 'app-runner'))) {
    ctx.logger.warn('app-runner: the browser port request could not be written; pages will run in a headless browser.')
  }
  const runner = new AppRunner({
    drivers,
    maxElements: () => config.maxElements.get(),
    changed: (owner) => {
      ctx.emit(APPS_CHANGED, owner)
    },
  })
  ctx.effect(() => () => runner.dispose())
  ctx.on('session/disposed', (session) => {
    runner.release(session.id).catch((error: unknown) => {
      ctx.logger.warn(`app-runner: closing the apps of a disposed session failed: ${reasons(error)}`)
    })
  })

  new AppRunnerService(ctx, runner, config)
}
