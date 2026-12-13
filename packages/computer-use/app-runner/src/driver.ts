/**
 * The seam between the tools and one way of running programs: a driver starts
 * targets, reports their UI, and acts on them. Only the runner calls a driver,
 * and never two things at once on one target.
 * @module
 */

import type { ClickAt, Image, InputEvent, ObserveOptions, Snapshot, StartSpec } from './types.ts'

/** A target a driver started; only the driver that created it may use it. */
export interface DriverTarget {
  /** Stable id of the target inside its driver. */
  readonly id: string
  /** Process id behind the target, when there is one. */
  readonly pid?: number
  /** Size of the target's window or page in pixels. */
  readonly width: number
  readonly height: number
  /** The driver's own place for the target; opaque to the runner. */
  readonly place?: string
}

/**
 * One way of running programs — a private desktop, background windows, a browser
 * tab. The runner is its only caller, and never two things at once on one target.
 */
export interface Driver {
  /** `app` drivers run programs; `page` drivers open web pages. */
  readonly kind: 'app' | 'page'
  /** The driver can bring a target to the user on request. */
  readonly canShow: boolean
  /** Starts a target, resolved once it has something to observe. */
  start(spec: StartSpec): Promise<DriverTarget>
  observe(target: DriverTarget, options: ObserveOptions): Promise<Snapshot>
  click(target: DriverTarget, at: ClickAt): Promise<void>
  /** Types text, or replaces the text of the element with that reference. */
  type(target: DriverTarget, text: string, ref: string | undefined): Promise<void>
  /** Presses one key or key combination, written as the tools take it: `Return`, `ctrl+s`. */
  key(target: DriverTarget, key: string): Promise<void>
  /** Loads a page in the target's tab. Page drivers only. */
  go?(target: DriverTarget, url: string): Promise<void>
  /** The target's window as an image as it is now. */
  frame(target: DriverTarget): Promise<Image>
  /** Forwards an input device event; without a target it goes to the session's desktop. */
  input(target: DriverTarget | undefined, event: InputEvent): Promise<void>
  /** Brings the target to the user because the user asked for it. The tools never call this. */
  show(target: DriverTarget): Promise<void>
  /** Gives the target back to the background where that is a separate step. */
  hide?(target: DriverTarget): Promise<void>
  /** True while the target has something to observe. */
  alive(target: DriverTarget): Promise<boolean>
  /** Stops the program behind the target. */
  stop(target: DriverTarget): Promise<void>
  /** Stops everything this driver started. */
  dispose(): Promise<void>
}

/** The drivers a build can create, by the kind of target they start. */
export interface DriverTable {
  readonly app?: () => Promise<Driver>
  readonly page?: () => Promise<Driver>
}
