/**
 * The accessibility reader against a scripted program: which application a
 * process registered, the tree with its roles, names, states, boxes, values,
 * and the two actions; a node that vanishes under the walk; and replies that
 * do not have the shape the interfaces promise.
 */
import { describe, expect, it } from 'vitest'
import { Accessibility, type TreeBusCall } from '../../src/linux/atspi.ts'
import { DBusError, type BusValue } from '../../src/linux/dbus.ts'

/** What one scripted object answers, by interface and member. */
type Scripted = Record<string, Record<string, BusValue[] | Error | Record<string, BusValue[] | Error>>>

/** A fake program on the accessibility bus, plus what the reader asked of it. */
class Fake {
  readonly asked: string[] = []
  /** The connection names the reader asked process ids for, in order. */
  readonly pidsAsked: string[] = []
  /** `GetConnectionUnixProcessID` answers, by connection name; a name left out has no owner. A non-number answer is the malformed case. */
  readonly owners = new Map<string, number | string>()

  constructor(private readonly objects: Scripted) {}

  /** The reader's `call`, recording every ask. Objects are keyed `destination path`. */
  get call(): TreeBusCall {
    return (destination, path, iface, member, _signature, args) => {
      this.asked.push(`${destination} ${iface}.${member} ${path}`)
      if (destination === 'org.freedesktop.DBus') {
        const sender = typeof args[0] === 'string' ? args[0] : ''
        this.pidsAsked.push(sender)
        const owner = this.owners.get(sender)
        if (owner === undefined) {
          return Promise.reject(new DBusError('org.freedesktop.DBus.Error.NameHasNoOwner', `Could not get PID of ${sender}`))
        }
        return Promise.resolve([owner])
      }
      const object = this.objects[`${destination} ${path}`]
      const entries = object as Record<string, BusValue[] | Error> | undefined
      let answer: BusValue[] | Error | undefined = entries?.[`${iface}.${member}`] ?? entries?.[`${iface.split('.').pop()}.${member}`]
      // A `Properties.Get` script that is a plain object answers by the requested property's name.
      if (member === 'Get' && iface === 'org.freedesktop.DBus.Properties' && answer !== undefined && !(answer instanceof Error) && !Array.isArray(answer)) {
        const wanted = typeof args[1] === 'string' ? args[1] : ''
        answer = (answer as Record<string, BusValue[] | Error>)[wanted]
      }
      if (answer instanceof Error) return Promise.reject(answer)
      if (answer === undefined) {
        return Promise.reject(new DBusError('org.a11y.atspi.Error.NoSuchAccessible', `${iface}.${member} on ${path} is gone`))
      }
      return Promise.resolve(answer)
    }
  }

  /** How often the reader asked a connection for its process id. */
  lookups(sender: string): number {
    return this.pidsAsked.filter(asked => asked === sender).length
  }
}

describe('the accessibility application of a process', () => {
  it('finds the application a process registered, and remembers each lookup', async () => {
    const fake = new Fake({
      'org.a11y.atspi.Registry /org/a11y/atspi/accessible/root': { 'Accessible.GetChildren': [[[':1.5', '/app'], [':1.7', '/other']]] },
    })
    fake.owners.set(':1.5', 4242)
    fake.owners.set(':1.7', 7)
    const a11y = new Accessibility(fake.call)
    await expect(a11y.application(4242)).resolves.toEqual({ sender: ':1.5', path: '/app', pid: 4242 })
    await expect(a11y.application(7)).resolves.toEqual({ sender: ':1.7', path: '/other', pid: 7 })
    await expect(a11y.application(99)).resolves.toBeUndefined()
    expect(fake.lookups(':1.5')).toBe(1)
  })

  it('treats a process the bus cannot name as no application', async () => {
    const fake = new Fake({
      'org.a11y.atspi.Registry /org/a11y/atspi/accessible/root': { 'Accessible.GetChildren': [[[':1.9', '/app']]] },
    })
    const a11y = new Accessibility(fake.call)
    await expect(a11y.application(0)).resolves.toBeUndefined()
    await expect(a11y.application(9)).resolves.toBeUndefined()
    expect(fake.lookups(':1.9')).toBe(1)
  })

  it('fails when the registry answers something else', async () => {
    const fake = new Fake({ 'org.a11y.atspi.Registry /org/a11y/atspi/accessible/root': { 'Accessible.GetChildren': [[[7, '/a']]] } })
    await expect(new Accessibility(fake.call).application(1)).rejects.toThrow('a program answered object references with something else')
  })
})

const ROOT_PAIRS: readonly (readonly [string, string])[] = [[':1.5', '/frame']]
const FRAME_PAIRS: readonly (readonly [string, string])[] = [
  [':1.5', '/entry'], [':1.5', '/button'], [':1.9', '/label'], [':1.5', '/gone'], [':1.5', '/pass'], [':1.5', '/slider'],
]
const COMPONENTS = ['org.a11y.atspi.Component', 'org.a11y.atspi.Accessible']
const TEXTED = [...COMPONENTS, 'org.a11y.atspi.Text']
const NAME = (value: string): BusValue[] => [{ signature: 's', value }]

/** The scripted tree of the GTK fixture, plus the oddities one test needs. */
function tree(): Scripted {
  return {
    ':1.5 /root': { 'Accessible.GetChildren': [ROOT_PAIRS] },
    ':1.5 /frame': {
      'Accessible.GetChildren': [FRAME_PAIRS],
      'Accessible.GetInterfaces': [COMPONENTS],
      'Accessible.GetRoleName': ['frame'],
      'Accessible.GetState': [[1 << 30]],
      'Properties.Get': NAME('Spike GTK'),
      'Component.GetExtents': [[0, 0, 420, 260]],
    },
    ':1.5 /entry': {
      'Accessible.GetInterfaces': [[...TEXTED, 'org.a11y.atspi.EditableText']],
      'Accessible.GetRoleName': ['text'],
      'Accessible.GetState': [[(1 << 7) | (1 << 8) | (1 << 11) | (1 << 12)]],
      'Properties.Get': NAME(''),
      'Component.GetExtents': [[24, 70, 372, 30]],
      'Text.GetText': ['hello'],
    },
    ':1.5 /button': {
      'Accessible.GetInterfaces': [[...COMPONENTS, 'org.a11y.atspi.Action']],
      'Accessible.GetRoleName': ['button'],
      'Accessible.GetState': [[(1 << 8) | (1 << 24)]],
      'Properties.Get': NAME('Apply'),
      'Component.GetExtents': [[13, 111, 394, 31]],
      'Action.GetActions': [[['press', 'do', '']]],
    },
    ':1.9 /label': {
      'Accessible.GetInterfaces': [['Text']],
      'Accessible.GetRoleName': ['label'],
      'Accessible.GetState': [[]],
      'Properties.Get': NAME('Ready'),
      'Text.GetText': ['Ready'],
    },
    ':1.5 /gone': {
      'Accessible.GetInterfaces': new DBusError('org.a11y.atspi.Error.NoSuchAccessible', 'gone'),
      'Accessible.GetRoleName': ['frame'],
      'Accessible.GetState': [[0]],
      'Properties.Get': NAME(''),
      'Accessible.GetChildren': [[[':1.5', '/gone/child should never be visited']]],
    },
    ':1.5 /pass': {
      'Accessible.GetInterfaces': [TEXTED],
      'Accessible.GetRoleName': ['password text'],
      'Accessible.GetState': [[]],
      'Properties.Get': NAME('Password'),
      'Text.GetText': ['hunter2'],
    },
    ':1.5 /slider': {
      'Accessible.GetInterfaces': [['org.a11y.atspi.Value']],
      'Accessible.GetRoleName': ['slider'],
      'Accessible.GetState': [[1 << 5, 1 << 10]],
      'Properties.Get': { Name: NAME(''), CurrentValue: [{ signature: 'd', value: 0.5 }] },
    },
  }
}

/** The application of the tree, as the reader is handed it. */
const APP = { sender: ':1.5', path: '/root', pid: 1 }

describe('the accessibility tree of an application', () => {
  it('walks the tree in document order, across connections, and reads what matters', async () => {
    const fake = new Fake(tree())
    const { nodes } = await new Accessibility(fake.call).tree(APP, 400)
    expect(nodes).toHaveLength(6)
    expect(nodes[0]).toEqual({
      ref: ':1.5 /frame',
      role: 'frame',
      name: 'Spike GTK',
      states: ['visible', 'disabled'],
      depth: 0,
      extents: [0, 0, 420, 260],
      clickable: false,
      editable: false,
    })
    expect(nodes[1]).toEqual({
      ref: ':1.5 /entry',
      role: 'text',
      name: '',
      states: ['editable', 'enabled', 'focusable', 'focused'],
      depth: 1,
      extents: [24, 70, 372, 30],
      value: 'hello',
      clickable: false,
      editable: true,
    })
    expect(nodes[2]).toEqual({
      ref: ':1.5 /button',
      role: 'button',
      name: 'Apply',
      states: ['enabled', 'sensitive'],
      depth: 1,
      extents: [13, 111, 394, 31],
      clickable: true,
      editable: false,
    })
    expect(nodes[3]).toMatchObject({ ref: ':1.9 /label', role: 'label', name: 'Ready', value: 'Ready' })
    expect(nodes[4]).toMatchObject({ ref: ':1.5 /pass', role: 'password text', name: 'Password' })
    expect(nodes[4]?.value).toBeUndefined()
    expect(nodes[5]).toMatchObject({ ref: ':1.5 /slider', value: '0.5', states: ['collapsed', 'has_popup', 'disabled'] })
  })

  it('names a roleless element, and leaves out a box of no size', async () => {
    const objects = tree()
    objects[':1.5 /slider']!['Accessible.GetRoleName'] = ['']
    objects[':1.5 /slider']!['Component.GetExtents'] = [[1, 2, 0, 0]]
    objects[':1.5 /slider']!['Accessible.GetInterfaces'] = [['org.a11y.atspi.Value', 'org.a11y.atspi.Component']]
    const { nodes } = await new Accessibility(new Fake(objects).call).tree(APP, 400)
    expect(nodes[5]).toMatchObject({ role: 'element' })
    expect(nodes[5]?.extents).toBeUndefined()
  })

  it('skips a node the program answers is gone, and does not walk into it', async () => {
    const fake = new Fake(tree())
    const { nodes, truncated } = await new Accessibility(fake.call).tree(APP, 400)
    expect(truncated).toBe(false)
    expect(nodes.map(node => node.ref)).not.toContain(':1.5 /gone')
    expect(fake.asked.filter(ask => ask.includes('/gone/child'))).toEqual([])
  })

  it('stops at the element limit, and says so', async () => {
    const { nodes, truncated } = await new Accessibility(new Fake(tree()).call).tree(APP, 4)
    expect(nodes.map(node => node.ref)).toEqual([':1.5 /frame', ':1.5 /entry', ':1.5 /button', ':1.9 /label'])
    expect(truncated).toBe(true)
  })

  it('fails the read when a program answers nothing at all', async () => {
    const objects = tree()
    objects[':1.5 /entry']!['Accessible.GetRoleName'] = new Error('the program hung up')
    await expect(new Accessibility(new Fake(objects).call).tree(APP, 400)).rejects.toThrow('the program hung up')
  })

  it('carries on when an answer of the second phase is gone, and fails on anything else', async () => {
    const objects = tree()
    objects[':1.5 /entry']!['Component.GetExtents'] = new DBusError('org.a11y.atspi.Error.NoSuchAccessible', 'gone')
    const { nodes } = await new Accessibility(new Fake(objects).call).tree(APP, 400)
    expect(nodes[1]?.extents).toBeUndefined()

    objects[':1.5 /button']!['Action.GetActions'] = new Error('the program hung up')
    await expect(new Accessibility(new Fake(objects).call).tree(APP, 400)).rejects.toThrow('the program hung up')
  })

  it('lets a lost value pass', async () => {
    const objects = tree()
    objects[':1.5 /slider']!['Properties.Get'] = {
      Name: NAME(''),
      CurrentValue: new DBusError('org.freedesktop.DBus.Error.UnknownProperty', 'gone'),
    }
    const { nodes } = await new Accessibility(new Fake(objects).call).tree(APP, 400)
    expect(nodes[5]?.value).toBeUndefined()
  })

  it('refuses a reply that does not have the shape the interface promises', async () => {
    // One node under one application, with the member under test scripted broken.
    const broken = (node: Record<string, BusValue[] | Error>): Scripted => ({
      'x /root': { 'Accessible.GetChildren': [[['x', '/n']]] },
      'x /n': { 'Accessible.GetInterfaces': [COMPONENTS], 'Accessible.GetRoleName': ['frame'], 'Accessible.GetState': [[0]], 'Properties.Get': NAME(''), ...node },
    })
    const cases: [string, Scripted][] = [
      ['a string', broken({ 'Accessible.GetRoleName': [7] })],
      ['an array', broken({ 'Accessible.GetState': ['states'] })],
      ['a property', broken({ 'Properties.Get': [5] })],
      ['a name', broken({ 'Properties.Get': [{ signature: 'u', value: 5 }] })],
      ['object references', { 'x /root': { 'Accessible.GetChildren': [[7, '/a']] } }],
      ['object references', { 'x /root': { 'Accessible.GetChildren': [[[7, '/a']]] } }],
      ['a box', broken({ 'Component.GetExtents': [['x', 0, 1, 1]] })],
      ['a box', broken({ 'Component.GetExtents': [[0, 0, 1]] })],
    ]
    for (const [what, objects] of cases) {
      await expect(new Accessibility(new Fake(objects).call).tree({ sender: 'x', path: '/root', pid: 1 }, 400))
        .rejects.toThrow(`a program answered ${what} with something else`)
    }
    const unnameable = new Fake({ 'org.a11y.atspi.Registry /org/a11y/atspi/accessible/root': { 'Accessible.GetChildren': [[[':1.5', '/app']]] } })
    unnameable.owners.set(':1.5', 'yes')
    void unnameable
    await expect(new Accessibility(unnameable.call).application(1)).rejects.toThrow('a program answered a number with something else')
  })
})

describe('the two direct actions', () => {
  it('runs an element\'s first action', async () => {
    const objects: Scripted = { ':1.5 /b': { 'Action.DoAction': [1] } }
    await expect(new Accessibility(new Fake(objects).call).activate(':1.5 /b')).resolves.toBe(true)
    objects[':1.5 /b']!['Action.DoAction'] = [0]
    await expect(new Accessibility(new Fake(objects).call).activate(':1.5 /b')).resolves.toBe(false)
  })

  it('replaces the text of an editable element, and refuses a program that did not take it', async () => {
    const objects: Scripted = { ':1.5 /e': { 'EditableText.SetTextContents': [true] } }
    const a11y = new Accessibility(new Fake(objects).call)
    await expect(a11y.replace(':1.5 /e', 'hello')).resolves.toBeUndefined()
    objects[':1.5 /e']!['EditableText.SetTextContents'] = [0]
    await expect(a11y.replace(':1.5 /e', 'hello')).rejects.toThrow('the program did not accept the text')
  })

  it('refuses a reference that does not address an element', async () => {
    const a11y = new Accessibility(new Fake({}).call)
    await expect(a11y.activate('just-a-path')).rejects.toThrow('"just-a-path" does not address an element')
  })
})
