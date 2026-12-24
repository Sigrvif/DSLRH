// @vitest-environment jsdom
/** CodeBody delegates read-only source to the code.viewer Factory and falls back to plain text on failure. */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseFileAddress, sessionFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { CodeBody } from '../src/client/code/CodeBody.tsx'
import type { CodeBodyProps } from '../src/client/code/CodeBody.tsx'
import type { DocumentContent } from '../src/client/document/contract.ts'

const SESSION = 'code-preview' as SessionId

afterEach(cleanup)

function contents(text: string, eof = true): DocumentContent {
  return {
    kind: 'text', text, eof,
    pages: text === '' && !eof ? [] : [{ offset: 1, text, lines: text === '' ? 0 : text.split('\n').length }],
  }
}

function props(content: DocumentContent, overrides: Partial<CodeBodyProps> = {}): CodeBodyProps {
  return {
    resourceAddress: sessionFileAddress(SESSION, 'source.ts'), sessionId: SESSION,
    content, wrap: false, scrollportRef: () => {},
    useTabInfo: () => ({
      sidebar: { expanded: true, fullscreen: false },
      panel: { id: 'pane-1' },
      tab: { id: 'tab-1', kind: 'text', contentId: sessionFileAddress(SESSION, 'source.ts'), title: 'source.ts',
        visible: true, navigation: { address: sessionFileAddress(SESSION, 'source.ts'), revision: 1 },
        signal: new AbortController().signal, actions: {} },
    }),
    ...overrides,
  } as CodeBodyProps
}

describe('CodeBody', () => {
  it('rejects malformed file addresses and renders nothing for byte contents', () => {
    expect(() => CodeBody(props(contents('plain'), { resourceAddress: 'not-a-file-address' })))
      .toThrow('not a file address')
    expect(CodeBody(props({ kind: 'bytes', data: new Uint8Array() }))).toBeNull()
    expect(parseFileAddress(sessionFileAddress(SESSION, 'source.ts'))?.path).toBe('source.ts')
  })

  it('delegates text to code.viewer and switches to plain text after a load failure', () => {
    let fail: (() => void) | undefined
    type FactoryInput = { code: string; partial: boolean; onLoadFailure: () => void }
    const renderFactorySlot = ((name: string, input: FactoryInput, options?: { fallback?: ReactNode }) => {
      if (name !== 'code.viewer') return options?.fallback ?? null
      fail = input.onLoadFailure
      return <button type="button" data-stub-editor onClick={input.onLoadFailure}>{input.code}|partial={String(input.partial)}</button>
    }) as CodeBodyProps['renderFactorySlot']
    const view = render(<CodeBody {...props(contents('const answer = 42', false), { renderFactorySlot })} />)
    expect(view.getByRole('button').textContent).toBe('const answer = 42|partial=true')
    fireEvent.click(view.getByRole('button'))
    expect(view.container.querySelector('[data-textpreview-plain]')).not.toBeNull()
    expect(view.container.textContent).toContain('const answer = 42')
    expect(fail).toBeTypeOf('function')
  })

  it('uses the fallback while the code.viewer Factory is absent', () => {
    const renderFactorySlot = ((_name: string, _input: unknown, options?: { fallback?: ReactNode }) =>
      options?.fallback ?? null) as CodeBodyProps['renderFactorySlot']
    const view = render(<CodeBody {...props(contents('const a = 1'), { renderFactorySlot })} />)
    expect(view.container.querySelector('[data-textpreview-plain]')).not.toBeNull()
    expect(view.container.textContent).toContain('const a = 1')
  })
})
