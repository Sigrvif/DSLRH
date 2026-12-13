/**
 * The Apps panel's model: one session's targets as the host reports them,
 * the selected target's live view at a few frames a second (faster while the
 * user is interacting, and only while the tab's body exists), and the user's
 * own actions — Take over, Hand back, Show tab, Stop, and the forwarded
 * pointer and keys.
 * @module
 */

import type { AppsFrame, AppsInputRequest, AppsStatus, AppsTargetRequest } from '@deepseek-ai/dsh-app-runner/types'

/** What the panel needs from the mounted `appRunner` remote. */
export interface AppsModelServices {
  status(request: { readonly sessionId: string }): Promise<AppsStatus>
  frame(request: AppsTargetRequest): Promise<AppsFrame>
  show(request: AppsTargetRequest): Promise<void>
  hide(request: AppsTargetRequest): Promise<void>
  stop(request: AppsTargetRequest): Promise<void>
  input(request: AppsInputRequest): Promise<void>
}

/** One wire answer of the mounted namespace: the envelope the calls return. */
type Answer<T> = { ok: true; value: T } | { ok: false; error: { message?: string } }

/**
 * The mounted `remote.appRunner` namespace, as this panel calls it. The face
 * is held as a plain structural type: reads of the namespace itself belong
 * to a context scope that declares it, and the calls then go through the
 * held object.
 */
export interface AppRunnerNamespace {
  status(request: { readonly sessionId: string }): Promise<Answer<AppsStatus>>
  frame(request: AppsTargetRequest): Promise<Answer<AppsFrame>>
  show(request: AppsTargetRequest): Promise<Answer<void>>
  hide(request: AppsTargetRequest): Promise<Answer<void>>
  stop(request: AppsTargetRequest): Promise<Answer<void>>
  input(request: AppsInputRequest): Promise<Answer<void>>
}

/** The frames a quiet panel draws with (about 4 a second). */
export const FRAME_IDLE_MS = 250

/** The frames a panel draws while the user is interacting (about 12 a second). */
export const FRAME_ACTIVE_MS = 85

/** How long after the last interaction the faster pace lingers. */
export const ACTIVE_QUIET_MS = 1200

/** How often the target list and the action log refresh. */
export const STATUS_MS = 2000

/** What the panel shows, as its view reads it. */
export interface AppsSnapshot {
  readonly status: AppsStatus | undefined
  /** The live view, as an object URL of the PNG and its natural size. */
  readonly frame: { url: string; width: number; height: number } | undefined
  /** True while the frame cannot be fetched (a dead target, a failed call). */
  readonly offline: boolean
  /** The selected target's name; the first target when none was chosen. */
  readonly selected: string | undefined
}

/**
 * One panel's state. The view subscribes; the loops run from `start` to
 * `stop`, which is the body's own mount lifetime — a hidden tab polls
 * nothing.
 */
export class AppsModel {
  private readonly listeners = new Set<() => void>()
  private timers: Array<ReturnType<typeof setInterval>> = []
  private currentUrl: string | undefined
  private state: AppsSnapshot = { status: undefined, frame: undefined, offline: false, selected: undefined }
  private stopped = true

  constructor(
    private readonly sessionId: string,
    private readonly services: AppsModelServices,
    private readonly revoke: (url: string) => void = (url) => { URL.revokeObjectURL(url) },
    private readonly create: (blob: Blob) => string = blob => URL.createObjectURL(blob),
    private readonly now: () => number = () => Date.now(),
  ) {
    // Field initializers run before parameter properties, so the clocks start here.
    this.lastFrameAt = this.now()
    this.lastActivity = this.now() - ACTIVE_QUIET_MS
  }

  /**
   * The view's subscription.
   * @param listener - what to run when the snapshot changes.
   * @returns the unsubscribe.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * The snapshot as it stands.
   * @returns the current targets, frame, and selection.
   */
  getSnapshot = (): AppsSnapshot => {
    return this.state
  }

  private frameTimer: ReturnType<typeof setTimeout> | undefined
  private lastFrameAt = 0
  private lastActivity = 0

  /**
   * Starts the loops: the status every couple of seconds, and a frame tick
   * that fetches at the interaction's pace.
   * @returns the stop, idempotent.
   */
  start(): () => void {
    this.stopped = false
    void this.refreshStatus().then(() => { if (!this.stopped) void this.refreshFrame() })
    this.timers.push(setInterval(() => { void this.refreshStatus() }, STATUS_MS))
    this.frameTimer = setTimeout(() => { this.frameTick() }, FRAME_ACTIVE_MS)
    return () => { this.stop() }
  }

  /** The pace a frame is due at: fast while the user is interacting. */
  private pace(): number {
    return this.now() - this.lastActivity < ACTIVE_QUIET_MS ? FRAME_ACTIVE_MS : FRAME_IDLE_MS
  }

  /** The frame tick: fetch when a frame is due, then reschedule. */
  private frameTick(): void {
    /* v8 ignore next 1 -- stop() clears the pending tick, so the guard is the contract's. */
    if (this.stopped) return
    if (this.now() - this.lastFrameAt >= this.pace()) {
      this.lastFrameAt = this.now()
      void this.refreshFrame()
    }
    this.frameTimer = setTimeout(() => { this.frameTick() }, FRAME_ACTIVE_MS)
  }

  /**
   * Stops the loops and drops the live view.
   */
  stop(): void {
    this.stopped = true
    for (const timer of this.timers) clearInterval(timer)
    if (this.frameTimer !== undefined) clearTimeout(this.frameTimer)
    this.timers = []
    this.frameTimer = undefined
    this.dropFrame()
  }

  /** Marks the user as interacting, so the frames speed up for a moment. */
  interact(): void {
    this.lastActivity = this.now()
  }

  /**
   * Selects the target the live view shows.
   * @param app - the target's name.
   */
  select(app: string): void {
    this.state = { ...this.state, selected: app }
    this.dropFrame()
    void this.refreshFrame()
  }

  /** The name of the target the panel is showing. */
  get selected(): string | undefined {
    return this.state.selected
  }

  /**
   * The user's Take over: the window comes forward.
   * @param app - the target's name.
   */
  async show(app: string): Promise<void> {
    await this.services.show({ sessionId: this.sessionId, app })
    await this.refreshStatus()
  }

  /**
   * The user's Hand back: the window returns behind everything.
   * @param app - the target's name.
   */
  async hide(app: string): Promise<void> {
    await this.services.hide({ sessionId: this.sessionId, app })
    await this.refreshStatus()
  }

  /**
   * The user's Show tab: the page's tab comes forward.
   * @param app - the target's name.
   */
  async showTab(app: string): Promise<void> {
    await this.services.show({ sessionId: this.sessionId, app })
    await this.refreshStatus()
  }

  /**
   * The user's Stop: the target closes.
   * @param app - the target's name.
   */
  async stopTarget(app: string): Promise<void> {
    await this.services.stop({ sessionId: this.sessionId, app })
    await this.refreshStatus()
    await this.refreshFrame()
  }

  /**
   * Forwards one pointer or key event of the live view.
   * @param app - the target's name.
   * @param event - the event in the live view's own pixels.
   */
  async input(app: string, event: AppsInputRequest['event']): Promise<void> {
    await this.services.input({ sessionId: this.sessionId, app, event })
    this.interact()
  }

  /** Refreshes out of band: the model started or stopped something. */
  poke(): void {
    if (this.stopped) return
    void this.refreshStatus()
    void this.refreshFrame()
  }

  /** Fetches the targets and the action log. */
  private async refreshStatus(): Promise<void> {
    try {
      const status = await this.services.status({ sessionId: this.sessionId })
      const selected = this.state.selected !== undefined && status.targets.some(one => one.name === this.state.selected)
        ? this.state.selected
        : status.targets[0]?.name
      this.state = { ...this.state, status, selected }
      this.notify()
    } catch {
      // A failed status leaves the last one up; the live view's own state says offline.
    }
  }

  /** Fetches the selected target's window as a picture. */
  private async refreshFrame(): Promise<void> {
    const app = this.state.selected
    if (app === undefined) {
      this.dropFrame()
      return
    }
    try {
      const frame = await this.services.frame({ sessionId: this.sessionId, app })
      const blob = new Blob([frame.png as BlobPart], { type: 'image/png' })
      const url = this.create(blob)
      if (this.currentUrl !== undefined) this.revoke(this.currentUrl)
      this.currentUrl = url
      this.state = { ...this.state, frame: { url, width: frame.width, height: frame.height }, offline: false }
      this.notify()
    } catch {
      this.dropFrame()
      this.state = { ...this.state, offline: true }
      this.notify()
    }
  }

  /** Drops the live view. */
  private dropFrame(): void {
    if (this.currentUrl !== undefined) this.revoke(this.currentUrl)
    this.currentUrl = undefined
    if (this.state.frame !== undefined || this.state.offline) {
      this.state = { ...this.state, frame: undefined, offline: false }
      this.notify()
    }
  }

  /** Runs the view's listeners. */
  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }
}
