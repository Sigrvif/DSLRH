/**
 * Full-fidelity content block and message rendering shared by decompress and
 * search_context indexing. Tool calls, reasoning, attachments, tool-change
 * blocks, and unknown future blocks never silently disappear from recovery.
 * @module
 */

import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'

function renderBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text
    case 'reasoning':
      return `[reasoning]\n${block.text}\n[/reasoning]`
    case 'tool-call':
      return `[tool-call id=${String(block.id)} name=${block.name}]\n${block.arguments}\n[/tool-call]`
    case 'image': {
      const image = block.attachment
      const name = image.name === undefined ? '' : ` name=${image.name}`
      const offloaded = block.offloaded === true ? ' offloaded' : ''
      return `[image id=${String(image.attachmentId)} media-type=${image.mediaType} ${String(image.width)}x${String(image.height)} bytes=${String(image.bytes)}${name}${offloaded}]`
    }
    case 'file':
      return `[file id=${String(block.attachment.attachmentId)} name=${block.attachment.name} bytes=${String(block.attachment.bytes)}]`
    case 'tool-addition':
      return `[tool-addition ${block.toolName}]`
    case 'tool-removal':
      return `[tool-removal ${block.toolName}]`
    default: {
      const record = block as { type?: unknown }
      const type = typeof record.type === 'string' ? record.type : 'unknown'
      let json: string
      try {
        json = JSON.stringify(block)
      } catch {
        json = String(block)
      }
      return `[${type}] ${json}`
    }
  }
}

/**
 * Render every content block faithfully as text, separated by newlines.
 * @param content - message content blocks to render.
 * @returns rendered text, or an empty string when every block is empty.
 */
export function renderContentBlocks(content: readonly ContentBlock[]): string {
  return content
    .map(renderBlock)
    .filter(text => text !== '')
    .join('\n')
}

/**
 * Render one original message for `decompress`, preserving role and tool-result
 * identity/error status.
 * @param message - original message from a fold.
 * @returns one recovery line (which may span multiple lines for structured blocks).
 */
export function renderFoldMessage(message: Message): string {
  const label = message.role === 'tool'
    ? `[tool result call=${String(message.toolCallId)}${message.isError === true ? ' error' : ''}]`
    : `[${message.role}]`
  const body = renderContentBlocks(message.content)
  return body === '' ? label : `${label} ${body}`
}
