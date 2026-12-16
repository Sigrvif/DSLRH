/** Late input insertions preserve references, subsequent edits, and undo ownership. */
import { Context } from '@deepseek-ai/cordis'
import { UNDO_COMMAND } from 'lexical'
import { expect, it, vi } from 'vitest'
import { SessionInputShell } from '../src/client/input/facade.ts'

function shell(): SessionInputShell {
  return new SessionInputShell({ actx: new Context(), defaultSink: vi.fn(), commandAttachments: {
    serialize: async () => [], release: () => {}, unsupportedNotice: () => '',
  } })
}

it('inserts text beside an existing reference and undoes only that insertion', async () => {
  const input = shell()
  try {
    input.setDraft('@ref')
    input.insertReference({ source: 'file', ref: 'src/main.ts', label: 'main.ts', clipboardText: '@[main.ts](src/main.ts)' },
      { start: 0, end: 4, draftRev: input.state.getSnapshot().draftRev })
    const original = input.state.getSnapshot()
    expect(input.actions.insertText(' check types', input.actions.captureInsertion())).toBe(true)
    expect(input.state.getSnapshot().draft).toContain('check types')
    expect(input.state.getSnapshot().occurrences).toEqual(original.occurrences)
    input.editor.dispatchCommand(UNDO_COMMAND, undefined)
    await vi.waitFor(() => { expect(input.state.getSnapshot().draft).toBe(original.draft) })
  } finally { input.dispose() }
})

// fork(context-editor): Reference in chat inserts plain `@path` text through
// InputActions.insertText(), which needs a token boundary after adjacent text.
it('separates an inserted @mention from adjacent non-whitespace text', () => {
  const input = shell()
  try {
    input.setDraft('See report.')
    const atEnd = { start: 'See report.'.length, end: 'See report.'.length, draftRev: input.state.getSnapshot().draftRev }
    expect(input.actions.insertText('@report.md ', atEnd)).toBe(true)
    expect(input.state.getSnapshot().draft).toBe('See report. @report.md ')

    input.setDraft('See ')
    const afterSpace = { start: 'See '.length, end: 'See '.length, draftRev: input.state.getSnapshot().draftRev }
    expect(input.actions.insertText('@report.md ', afterSpace)).toBe(true)
    expect(input.state.getSnapshot().draft).toBe('See @report.md ')

    input.setDraft('next')
    expect(input.actions.insertText('@report.md ', { start: 0, end: 0, draftRev: input.state.getSnapshot().draftRev })).toBe(true)
    expect(input.state.getSnapshot().draft).toBe('@report.md next')
  } finally { input.dispose() }
})

it('refuses results captured before a user edit or after editor disposal', () => {
  const input = shell()
  input.setDraft('before')
  const span = input.actions.captureInsertion()
  input.setDraft('my newer text')
  expect(input.actions.insertText('late voice', span)).toBe(false)
  expect(input.state.getSnapshot().draft).toBe('my newer text')
  const latest = input.actions.captureInsertion()
  input.dispose()
  expect(input.actions.insertText('late voice', latest)).toBe(false)
})
