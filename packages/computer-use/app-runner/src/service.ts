/**
 * The `appRunner` remote: what the Apps panel needs for one session.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Config } from './config.ts'
import { AppError } from './error.ts'
import type { AppRunner } from './runner.ts'
import type { AppsFrame, AppsInputRequest, AppsStatusRequest, AppsStatus, AppsTargetRequest } from './types.ts'

/**
 * What the panel receives for a failure: a refusal with its code, shown as it
 * is. Anything else is not a refusal the panel knows, and passes on unchanged.
 * @param error - what a runner operation threw.
 * @returns the remote error for a refusal; the failure itself for anything else.
 */
export function forPanel(error: unknown): unknown {
  return error instanceof AppError ? new RemoteError(`appRunner/${error.code}`, error.message, {}) : error
}

/** Runs a panel operation; a refusal reaches the panel as the error it shows as it is. */
async function panel<T>(run: () => Promise<T>): Promise<T> {
  return run().catch((error: unknown) => {
    throw forPanel(error)
  })
}

/**
 * The panel's window on the app tools: one session's targets and action log,
 * a target's window as an image, and the user's own requests for a target —
 * bring it forward, send it back, close it, and type or click in it. Bringing
 * a target forward starts here, at the user's request; no tool of the
 * model's reaches it.
 */
export class AppRunnerService extends TypertRemoteService {
  private readonly runner: AppRunner
  private readonly config: Config
  /** Shared per-model image-input cache for every preset-scoped tool half on this host. */
  private readonly imageViewing = new Map<string, boolean>()

  constructor(ctx: Context, runner: AppRunner, config: Config) {
    super(ctx, 'appRunner')
    this.runner = runner
    this.config = config
  }

  /**
   * Whether the app tools are offered to models, read live from the settings.
   * @returns the master switch's current value.
   */
  enabled(): boolean {
    return this.config.enabled.get()
  }

  /**
   * The models that receive the app tools, read live from the settings.
   * @returns the configured model allowlist; empty means every model.
   */
  models(): readonly string[] {
    return this.config.models.get()
  }

  /**
   * The runner the preset-scoped app-tools plugin drives.
   * @returns the host runner shared with the panel remote.
   */
  get toolsRunner(): AppRunner {
    return this.runner
  }

  /**
   * Whether a model's image-input capability is already known to any preset tool half.
   * @param provider - provider route id.
   * @param model - model id within the route.
   * @returns true or false once resolved, otherwise undefined.
   */
  cachedImageViewing(provider: string, model: string): boolean | undefined {
    return this.imageViewing.get(`${provider}\n${model}`)
  }

  /**
   * Remember a model's image-input capability for every preset tool half.
   * @param provider - provider route id.
   * @param model - model id within the route.
   * @param viewable - whether the model accepts image input.
   */
  rememberImageViewing(provider: string, model: string, viewable: boolean): void {
    this.imageViewing.set(`${provider}\n${model}`, viewable)
  }

  /**
   * The session's targets and action log.
   * @param request - the session to report on.
   * @returns the targets, the log, and what cannot run on this system when something cannot.
   */
  @Remote
  status(request: AppsStatusRequest): Promise<AppsStatus> {
    return Promise.resolve(this.runner.status(SessionId(request.sessionId)))
  }

  /**
   * A target's window as PNG bytes, for the panel's live view.
   * @param request - the session and the target to capture.
   * @returns the encoded image and its size in pixels.
   */
  @Remote
  async frame(request: AppsTargetRequest): Promise<AppsFrame> {
    return panel(async () => {
      const image = await this.runner.frame(SessionId(request.sessionId), request.app)
      return { png: image.data, width: image.width, height: image.height }
    })
  }

  /**
   * Brings a target to the user, from the panel's button.
   * @param request - the session and the target to bring forward.
   * @returns when the target is in front of the user.
   */
  @Remote('show')
  async show(request: AppsTargetRequest): Promise<void> {
    return panel(() => this.runner.show(SessionId(request.sessionId), request.app))
  }

  /**
   * Gives a target back to the background, from the panel's button.
   * @param request - the session and the target to send back.
   * @returns when the target is off the user's screen again.
   */
  @Remote('hide')
  async hide(request: AppsTargetRequest): Promise<void> {
    return panel(() => this.runner.hide(SessionId(request.sessionId), request.app))
  }

  /**
   * Closes a target and the program behind it, from the panel's Stop button.
   * @param request - the session and the target to close.
   * @returns when the target is closed.
   */
  @Remote('stop')
  async stop(request: AppsTargetRequest): Promise<void> {
    return panel(() => this.runner.stop(SessionId(request.sessionId), request.app))
  }

  /**
   * Forwards one input device event from the panel's live view.
   * @param request - the session, the target, and the event to forward.
   * @returns when the event reached the target.
   */
  @Remote('input')
  async input(request: AppsInputRequest): Promise<void> {
    return panel(() => this.runner.input(SessionId(request.sessionId), request.app, request.event))
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /**
     * The remote the Apps panel calls for one session — its targets and
     * action log, a target's window as PNG bytes, show and hide on the user's
     * request, stop, and the user's forwarded input. Nothing here is the
     * model's to call: no tool brings a target to the user's screen.
     */
    appRunner: AppRunnerService
  }
}
