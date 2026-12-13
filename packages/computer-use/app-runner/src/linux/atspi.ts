/**
 * The accessibility tree of a program over AT-SPI: which application a process
 * registered, its elements with their roles, names, states, and boxes, and
 * the two actions that reach an element directly — its own action, and
 * replacing its text.
 * @module
 */

import { DBusError, type BusValue } from './dbus.ts'

/**
 * Calls a method on the accessibility bus and waits for its reply:
 * `call(destination, path, interface, member, signature, args, timeoutMs)`.
 */
export type TreeBusCall = (
  destination: string,
  path: string,
  iface: string,
  member: string,
  signature: string,
  args: readonly BusValue[],
  timeoutMs: number,
) => Promise<BusValue[]>

/** An application registered with the accessibility registry. */
export interface Application {
  /** Its unique name on the accessibility bus. */
  readonly sender: string
  /** Its object at the registry. */
  readonly path: string
  /** The process behind it. */
  readonly pid: number
}

/** One element of a program's accessibility tree. */
export interface Accessible {
  /** How later actions address the element: its connection's name and its object path. */
  readonly ref: string
  /** Role as the program's toolkit names it: `button`, `text`, `menu item`, ... */
  readonly role: string
  /** Accessible name; empty when the element has none. */
  readonly name: string
  /** States in the toolkit's words — `focused`, `checked`, `expanded`, ... — plus `disabled`. */
  readonly states: readonly string[]
  /** Nesting level below the window the element is in. */
  readonly depth: number
  /** `[x, y, width, height]` as the program reports them; absent when it reports none. */
  readonly extents?: readonly [number, number, number, number]
  /** The text the element shows or holds, or its value; absent when it has neither. */
  readonly value?: string
  /** The element has an action of its own, which reaches it without the pointer. */
  readonly clickable: boolean
  /** The element's text can be replaced directly. */
  readonly editable: boolean
}

/** What one walk of a tree found. */
export interface Tree {
  /** The elements in document order. */
  readonly nodes: readonly Accessible[]
  /** The walk stopped at the element limit. */
  readonly truncated: boolean
}
const DAEMON = 'org.freedesktop.DBus'
const A11Y = 'org.a11y.atspi'
const ACCESSIBLE = `${A11Y}.Accessible`
const COMPONENT = `${A11Y}.Component`
const TEXT = `${A11Y}.Text`
const EDITABLE_TEXT = `${A11Y}.EditableText`
const VALUE = `${A11Y}.Value`
const ACTION = `${A11Y}.Action`
const PROPERTIES = 'org.freedesktop.DBus.Properties'
const REGISTRY = `${A11Y}.Registry`
const ROOT = '/org/a11y/atspi/accessible/root'

/** How long a program gets to answer one call (ms). */
const CALL_TIMEOUT_MS = 5_000

/** The most characters of one element's text that are read. */
const TEXT_LIMIT = 200

/** The role of a password field, whose text stays unread. */
const PASSWORD = 'password text'

/** AtspiStateType, by bit. */
const STATES: readonly string[] = [
  'invalid', 'active', 'armed', 'busy', 'checked', 'collapsed', 'defective', 'editable', 'enabled', 'expandable', 'expanded', 'focusable',
  'focused', 'has_tooltip', 'horizontal', 'iconized', 'modal', 'multi_line', 'multiselectable', 'opaque', 'pressed', 'resizable', 'selectable',
  'selected', 'sensitive', 'showing', 'single_line', 'stale', 'transient', 'vertical', 'visible', 'manages_descendants', 'indeterminate',
  'required', 'truncated', 'animated', 'invalid_entry', 'supports_autocompletion', 'selectable_text', 'is_default', 'visited', 'checkable',
  'has_popup', 'read_only',
]

const malformed = (what: string): Error => new Error(`a program answered ${what} with something else`)

/** The reply's one value, which the interface promises is a string. */
function text(values: readonly BusValue[]): string {
  const value = values[0]
  if (typeof value !== 'string') throw malformed('a string')
  return value
}

/** The reply's one value, which the interface promises is a number. */
function number(values: readonly BusValue[]): number {
  const value = values[0]
  if (typeof value !== 'number') throw malformed('a number')
  return value
}

/** The reply's one value, which the interface promises is an array. */
function list(values: readonly BusValue[]): readonly BusValue[] {
  const value = values[0]
  if (!Array.isArray(value)) throw malformed('an array')
  return value as readonly BusValue[]
}

/** The value inside the variant a property read returns. */
function property(values: readonly BusValue[]): BusValue {
  const variant = values[0]
  if (typeof variant !== 'object' || Array.isArray(variant) || !('value' in variant)) throw malformed('a property')
  return variant.value
}

/** The reply's value as object references, the `(so)` pairs AT-SPI lists children as. */
function references(values: readonly BusValue[]): readonly (readonly [string, string])[] {
  return list(values).map((entry) => {
    if (!Array.isArray(entry)) throw malformed('object references')
    const [sender, path] = entry as readonly BusValue[]
    if (typeof sender !== 'string' || typeof path !== 'string') throw malformed('object references')
    return [sender, path] as const
  })
}

/** The reply's value as a box; undefined when the program reports one without a size. */
function box(values: readonly BusValue[]): readonly [number, number, number, number] | undefined {
  const value = list(values)
  if (!Array.isArray(value) || value.length < 4) throw malformed('a box')
  const [x, y, width, height] = value as readonly BusValue[]
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') throw malformed('a box')
  return width > 0 && height > 0 ? [x, y, width, height] : undefined
}

/** The state names a `GetState` reply lists, plus `disabled` when the element is not enabled. */
function states(words: readonly BusValue[]): string[] {
  const names = STATES.filter((_, bit) => {
    const word = words[Math.floor(bit / 32)]
    return typeof word === 'number' && ((word >>> (bit % 32)) & 1) === 1
  })
  return names.includes('enabled') ? names : [...names, 'disabled']
}

/** An element reference as {@link Accessible.ref} gives it: the connection's name and the object path. */
function split(ref: string): { sender: string; path: string } {
  const at = ref.indexOf(' ')
  if (at < 0) throw new Error(`"${ref}" does not address an element`)
  return { sender: ref.slice(0, at), path: ref.slice(at + 1) }
}

/** What the call gave; undefined when the program answered that the node is gone. Any other failure fails the read. */
async function kept<T>(call: Promise<T>): Promise<T | undefined> {
  try {
    return await call
  } catch (error) {
    if (error instanceof DBusError) return undefined
    throw error
  }
}

/**
 * Reads programs' accessibility trees over one connection to an accessibility
 * bus. A node can vanish while it is read, when the program changes its UI
 * under the walk; such a node is left out, while a program that answers
 * nothing fails the read.
 */
export class Accessibility {
  /** Process ids by connection name; the bus never gives one process another's unique name. */
  private readonly pids = new Map<string, number>()

  constructor(private readonly call: TreeBusCall) {}

  /**
   * The application a process registered.
   * @param pid - the process to find.
   * @returns its entry at the registry; undefined until it has registered, or when the bus cannot name its process.
   */
  async application(pid: number): Promise<Application | undefined> {
    const registered = await this.call(REGISTRY, ROOT, ACCESSIBLE, 'GetChildren', '', [], CALL_TIMEOUT_MS)
    for (const [sender, path] of references(registered)) {
      let owner = this.pids.get(sender)
      if (owner === undefined) {
        // A process the bus cannot name is never the one looked for.
        const named = await this.call(DAEMON, '/org/freedesktop/DBus', DAEMON, 'GetConnectionUnixProcessID', 's', [sender], CALL_TIMEOUT_MS).then(number, () => 0)
        owner = named
        this.pids.set(sender, owner)
      }
      if (owner > 0 && owner === pid) return { sender, path, pid }
    }
    return undefined
  }

  /**
   * Walks an application's tree in document order.
   * @param app - the application to read.
   * @param limit - the most elements the walk lists.
   * @returns the elements, and whether the limit stopped the walk.
   */
  async tree(app: Application, limit: number): Promise<Tree> {
    const nodes: Accessible[] = []
    let truncated = false
    const walk = async (sender: string, path: string, depth: number): Promise<void> => {
      if (nodes.length >= limit) {
        truncated = true
        return
      }
      const node = await this.read(sender, path, depth)
      if (node === undefined) return
      nodes.push(node)
      for (const [child, at] of await this.children(sender, path)) await walk(child, at, depth + 1)
    }
    for (const [sender, path] of await this.children(app.sender, app.path)) await walk(sender, path, 0)
    return { nodes, truncated }
  }

  /**
   * Runs an element's first action — the one its toolkit calls click, press, or activate.
   * @param ref - the element, as {@link Accessible.ref} gives it.
   * @returns whether the program ran the action.
   */
  async activate(ref: string): Promise<boolean> {
    const { sender, path } = split(ref)
    // The bridges disagree on the reply: the GTK4 one answers a boolean, the GTK3 one a 32-bit zero/one.
    const reply = (await this.ask(sender, path, ACTION, 'DoAction', 'i', [0]))[0]
    return reply === true || reply === 1
  }

  /**
   * Replaces the text of an editable element.
   * @param ref - the element, as {@link Accessible.ref} gives it.
   * @param replacement - the text the element holds afterwards.
   */
  async replace(ref: string, replacement: string): Promise<void> {
    const { sender, path } = split(ref)
    const accepted = await this.ask(sender, path, EDITABLE_TEXT, 'SetTextContents', 's', [replacement])
    if (accepted[0] !== true) throw new Error('the program did not accept the text')
  }

  private ask(sender: string, path: string, iface: string, member: string, signature = '', args: readonly BusValue[] = []): Promise<BusValue[]> {
    return this.call(sender, path, iface, member, signature, args, CALL_TIMEOUT_MS)
  }

  /** The node's children; none when the program no longer has the node. */
  private async children(sender: string, path: string): Promise<readonly (readonly [string, string])[]> {
    return await kept(this.ask(sender, path, ACCESSIBLE, 'GetChildren').then(references)) ?? []
  }

  /** What a node exposes and is; undefined when the program no longer has it. */
  private async read(sender: string, path: string, depth: number): Promise<Accessible | undefined> {
    // Four calls in flight at once, so a node costs two round trips and not six.
    const base = await kept(Promise.all([
      this.ask(sender, path, ACCESSIBLE, 'GetInterfaces'),
      this.ask(sender, path, PROPERTIES, 'Get', 'ss', [ACCESSIBLE, 'Name']),
      this.ask(sender, path, ACCESSIBLE, 'GetRoleName'),
      this.ask(sender, path, ACCESSIBLE, 'GetState'),
    ]))
    if (base === undefined) return undefined
    const [interfaces, name, role, bits] = base
    const has = (iface: string): boolean => list(interfaces).some(named => named === iface || named === iface.slice(A11Y.length + 1))
    const titled = text(role)
    const named = property(name)
    if (typeof named !== 'string') throw malformed('a name')
    const [extents, value, actions] = await Promise.all([
      has(COMPONENT) ? kept(this.ask(sender, path, COMPONENT, 'GetExtents', 'u', [0]).then(box)) : undefined,
      this.holds(sender, path, titled, has),
      has(ACTION) ? kept(this.ask(sender, path, ACTION, 'GetActions').then(list)) : undefined,
    ])
    return {
      ref: `${sender} ${path}`,
      role: titled || 'element',
      name: named,
      states: states(list(bits)),
      depth,
      ...(extents === undefined ? {} : { extents }),
      ...(value === undefined ? {} : { value }),
      clickable: actions !== undefined && actions.length > 0,
      editable: has(EDITABLE_TEXT),
    }
  }

  /** The text or the value an element holds; the text of a password field stays unread. */
  private async holds(sender: string, path: string, role: string, has: (iface: string) => boolean): Promise<string | undefined> {
    if (has(VALUE)) {
      const current = await kept(this.ask(sender, path, PROPERTIES, 'Get', 'ss', [VALUE, 'CurrentValue']).then(property))
      return typeof current === 'string' || typeof current === 'number' ? String(current) : undefined
    }
    if (!has(TEXT) || role === PASSWORD) return undefined
    return text(await this.ask(sender, path, TEXT, 'GetText', 'ii', [0, TEXT_LIMIT]))
  }
}
