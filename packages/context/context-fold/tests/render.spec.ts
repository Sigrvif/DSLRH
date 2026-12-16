/** Full-fidelity content-block rendering shared by decompress and search. */
import { ToolCallId, createToolResultMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { renderContentBlocks, renderFoldMessage } from '../src/render.ts'

describe('full-fidelity rendering', () => {
  it('renders every content block kind without dropping tool calls or attachments', () => {
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'visible text' },
      { type: 'reasoning', text: 'private thought' },
      { type: 'tool-call', id: ToolCallId('call-1'), name: 'read', arguments: '{"path":"src/a.ts","line":42}' },
      {
        type: 'image',
        attachment: {
          attachmentId: 'img-1',
          mediaType: 'image/png',
          bytes: 1234,
          width: 640,
          height: 480,
          name: 'shot.png',
        } as never,
      },
      {
        type: 'file',
        attachment: { attachmentId: 'file-1', name: 'notes.txt', bytes: 456 } as never,
      },
      { type: 'tool-addition', toolName: 'grep' },
      { type: 'tool-removal', toolName: 'legacy_tool' },
      { type: 'custom-block', payload: { keep: true } } as never,
    ]
    const text = renderContentBlocks(blocks)
    expect(text).toContain('visible text')
    expect(text).toContain('[reasoning]')
    expect(text).toContain('private thought')
    expect(text).toContain('[tool-call id=call-1 name=read]')
    expect(text).toContain('{"path":"src/a.ts","line":42}')
    expect(text).toContain('[image id=img-1')
    expect(text).toContain('media-type=image/png')
    expect(text).toContain('640x480')
    expect(text).toContain('bytes=1234')
    expect(text).toContain('name=shot.png')
    expect(text).toContain('[file id=file-1 name=notes.txt bytes=456]')
    expect(text).toContain('[tool-addition grep]')
    expect(text).toContain('[tool-removal legacy_tool]')
    expect(text).toContain('[custom-block]')
    expect(text).toContain('"keep":true')
  })

  it('marks tool-result identity, error status, and content in recovered messages', () => {
    const message = createToolResultMessage({
      callId: ToolCallId('call-9'),
      content: [{ type: 'text', text: 'boom output' }],
      isError: true,
    })
    const text = renderFoldMessage(message)
    expect(text).toContain('[tool result call=call-9 error]')
    expect(text).toContain('boom output')
  })
})
