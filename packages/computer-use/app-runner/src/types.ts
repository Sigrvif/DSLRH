import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Value types of the app runner: what a driver reports about a target, what
 * the tools hand back to the model, and what the panel asks for.
 * @module
 */

/** A rectangle in pixels, counted from the top-left corner of the target's window. */
export interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** An image of a target as PNG bytes. */
export interface Image {
  readonly width: number
  readonly height: number
  readonly data: Uint8Array
}

/** One element of a target's UI, as its driver reports it. */
export interface Element {
  /** How the driver addresses the element in a later action; opaque everywhere else. */
  readonly ref: string
  /** Role shown to the model: `button`, `text`, `menu item`, ... */
  readonly role: string
  /** Accessible name; empty when the element has none. */
  readonly name: string
  /** Text or value the element shows or holds; absent when it has none. */
  readonly value?: string
  /** States worth telling the model about: `editable`, `focused`, `checked`, `disabled`, ... */
  readonly states: readonly string[]
  /** Nesting level below the target's root. */
  readonly depth: number
  /** Window-relative box; absent when the program reports no positions. */
  readonly box?: Box
  /** The driver can click the element through the element's own action. */
  readonly clickable: boolean
  /** The driver can replace the element's text directly. */
  readonly editable: boolean
}

/** What a driver reports for one look at a target. */
export interface Snapshot {
  /** Window title, or the program's name when it has none. */
  readonly title: string
  /** Address of a web page, when the target is one. */
  readonly location?: string
  /** In document order; an element's number is its position plus one. */
  readonly elements: readonly Element[]
  /** The window as an image, when one was taken. */
  readonly image?: Image
  /** The driver left elements out on its own. */
  readonly truncated?: boolean
}

/** A {@link Snapshot} with its number and the limits applied. */
export interface Observation extends Snapshot {
  /** Grows by one for every observation of its target. */
  readonly seq: number
  /** The name the model knows the target by. */
  readonly app: string
  /** `app` for a program, `page` for a web page. */
  readonly kind: 'app' | 'page'
  /** Elements were left out because the element limit was reached. */
  readonly truncated: boolean
  /** The element the observation was narrowed to, when it was. */
  readonly scope?: string
}

/** What a target is started with. */
export interface StartSpec {
  /** Program to run. */
  readonly command?: string
  /** Arguments for the program, passed on as they are. */
  readonly args?: readonly string[]
  /** Working directory for the program. */
  readonly cwd?: string
  /** Web page to open instead of a program. */
  readonly url?: string
  /** Name for the target in later calls. */
  readonly name?: string
}

/** What a driver takes into account for one observation. */
export interface ObserveOptions {
  /** The most elements the observation may list. */
  readonly maxElements: number
  /** List only what is inside the element with this reference. */
  readonly within?: string
  /** Include an image of the target. */
  readonly screenshot?: boolean
}

/** Where a click goes. */
export interface ClickAt {
  /** The element to click. */
  readonly ref?: string
  /** Position in the window, counted from its top-left corner. */
  readonly x?: number
  readonly y?: number
  /** A direction to scroll in instead of clicking. */
  readonly scroll?: 'up' | 'down' | 'left' | 'right'
}

/** An input device event, as the panel forwards it. */
export type InputEvent =
  | { readonly type: 'pointerMove'; readonly x: number; readonly y: number }
  | { readonly type: 'pointerDown' | 'pointerUp'; readonly x: number; readonly y: number; readonly button: 'left' | 'middle' | 'right' }
  | { readonly type: 'wheel'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  | { readonly type: 'keyDown' | 'keyUp'; readonly key: string }

/** One target as the panel lists it. */
export interface AppsTarget {
  /** The name the model uses for the target. */
  readonly name: string
  /** Window title or page title. */
  readonly title: string
  /** `app` for a program, `page` for a web page. */
  readonly kind: 'app' | 'page'
  readonly width: number
  readonly height: number
  /** Process id behind the target, when there is one. */
  readonly pid?: number
  /** The driver can bring the target to the user on request. */
  readonly canShow: boolean
}

/** One line of the action log the panel shows. */
export interface AppsLogEntry {
  /** When the action ran (milliseconds since the epoch). */
  readonly at: number
  /** Name of the target the action concerned. */
  readonly app: string
  /** The action, in the model's terms: `click [3]`, `type "hello"`, `key ctrl+s`. */
  readonly action: string
  /** Whether the action was refused or failed. */
  readonly failed: boolean
}

/** What the panel needs to draw one session's targets. */
export interface AppsStatus {
  readonly targets: readonly AppsTarget[]
  /** The session's action log, oldest first. */
  readonly log: readonly AppsLogEntry[]
  /** Why programs cannot run on this system, when they cannot. */
  readonly unavailable?: string
}

/** A target as the tools address it. */
export interface AppsTargetRequest {
  readonly sessionId: string
  readonly app: string
}

/** A session as the panel addresses it. */
export interface AppsStatusRequest {
  readonly sessionId: string
}

/** A forwarded input event. */
export interface AppsInputRequest extends AppsTargetRequest {
  /** The event; positions count from the top-left of what the panel shows. */
  readonly event: InputEvent
}

/** A panel frame. */
export interface AppsFrame {
  readonly png: Uint8Array
  readonly width: number
  readonly height: number
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** No target of the session has that name. */
    'appRunner/unknown-app': Record<string, never>
    /** The element number is outside what was last observed. */
    'appRunner/range': Record<string, never>
    /** The app changed under the element number that was used. */
    'appRunner/stale': Record<string, never>
    /** The target's window is gone. */
    'appRunner/gone': Record<string, never>
    /** Nothing on this system can run programs or open pages the tools can drive. */
    'appRunner/unavailable': Record<string, never>
    /** The driver cannot do this operation. */
    'appRunner/unsupported': Record<string, never>
    /** The driver tried and failed. */
    'appRunner/failed': Record<string, never>
  }
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A session's targets or its action log changed: one started or closed,
     * or an action was logged.
     * @mode emit
     * @param sessionId - the session whose targets or log changed.
     */
    'apps/changed'(sessionId: SessionId): void
  }
}
