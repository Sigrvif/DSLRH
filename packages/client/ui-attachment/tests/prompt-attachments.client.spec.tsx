// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { FILE_DRAG_TOKEN_TYPE } from '@deepseek-ai/dsh-util-file-drag'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import type { PromptAttachmentItem } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PromptAttachments } from '../src/client/PromptAttachments.tsx'

type Props = Parameters<typeof PromptAttachments>[0]

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const t = ((key: string, params?: Readonly<Record<string, unknown>>): string => {
  const name = typeof params?.name === 'string' ? params.name : ''
  if (key === 'file.remove') return `file.remove:${name}`
  if (key === 'file.retry') return `file.retry:${name}`
  if (key === 'image.remove') return `image.remove:${name}`
  return key
}) as Props['t']

const imageRef = {
  attachmentId: 'att-img' as never,
  mediaType: 'image/png' as const,
  bytes: 1234,
  width: 10,
  height: 10,
  name: 'cat.png',
}

const fileRef = {
  attachmentId: 'att-file' as never,
  name: 'notes.txt',
  bytes: 4096,
}

function props(overrides: Partial<Props> = {}): Props {
  return {
    items: [],
    canAdd: true,
    onAddFiles: () => {},
    onRemove: () => {},
    onRetry: () => {},
    loadImage: vi.fn(() => Promise.resolve('blob:stored')),
    fileDrag: {
      prepare: vi.fn(() => Promise.reject(new Error('unused'))),
      reportFailure: () => {},
    },
    readFileDrag: () => undefined,
    t,
    renderFactorySlot: (() => null) as Props['renderFactorySlot'],
    ...overrides,
  } as Props
}

function storedImage(key = 's-img'): PromptAttachmentItem {
  return { key, kind: 'image', source: 'stored', attachment: imageRef }
}

function storedFile(key = 's-file'): PromptAttachmentItem {
  return { key, kind: 'file', source: 'stored', attachment: fileRef }
}

function draftImage(key: string, upload?: { status: 'uploading'; loaded: number; total?: number; message?: string } | { status: 'ready' } | { status: 'error'; message: string; reason?: string }): PromptAttachmentItem {
  return {
    key,
    kind: 'image',
    source: 'draft',
    file: new File(['image'], `${key}.png`, { type: 'image/png' }),
    previewUrl: `blob:${key}`,
    ...(upload === undefined ? {} : { upload }),
  } as PromptAttachmentItem
}

function draftFile(key: string, upload?: { status: 'uploading'; loaded: number; total?: number } | { status: 'ready' } | { status: 'error'; message: string; reason?: string }): PromptAttachmentItem {
  return {
    key,
    kind: 'file',
    source: 'draft',
    file: new File(['file'], `${key}.txt`, { type: 'text/plain' }),
    ...(upload === undefined ? {} : { upload }),
  } as PromptAttachmentItem
}

const limits: ImageAttachmentLimits = {
  maxImagesPerMessage: 2,
  maxImageBytes: 1024,
  maxMessageImageBytes: 2048,
  maxImagePixels: 1_000_000,
  maxImageDimension: 512,
  mediaTypes: ['image/png'],
}

describe('PromptAttachments', () => {
  it('renders stored images and files and removes them by key', async () => {
    const onRemove = vi.fn()
    const loadImage = vi.fn(() => Promise.resolve('blob:stored'))
    const view = render(<PromptAttachments {...props({
      items: [storedImage(), storedFile()],
      onRemove,
      loadImage,
    })} />)

    await waitFor(() => { expect(loadImage).toHaveBeenCalledWith(imageRef) })
    expect(view.getByText('notes.txt')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'image.remove:cat.png' }))
    fireEvent.click(view.getByRole('button', { name: 'file.remove:notes.txt' }))
    expect(onRemove).toHaveBeenNthCalledWith(1, 's-img')
    expect(onRemove).toHaveBeenNthCalledWith(2, 's-file')
  })

  it('adds files through the picker and local drops', () => {
    const onAddFiles = vi.fn()
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    const view = render(<PromptAttachments {...props({
      onAddFiles,
      readFileDrag: transfer => transfer.getData('application/x-dsh-file') === 'token' ? new File(['t'], 'token.txt') : undefined,
    })} />)

    fireEvent.click(view.getByRole('button', { name: 'attachment.add' }))
    expect(click).toHaveBeenCalledTimes(1)

    const picked = new File(['pick'], 'pick.txt', { type: 'text/plain' })
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [picked] } })
    expect(onAddFiles).toHaveBeenCalledWith([picked])
    expect(input.value).toBe('')

    const root = view.container.querySelector('[data-prompt-attachments]')!
    const dropped = new File(['drop'], 'drop.txt', { type: 'text/plain' })
    const filesTransfer = { types: ['Files'], files: [dropped], dropEffect: 'none' }
    expect(fireEvent.dragOver(root, { dataTransfer: filesTransfer })).toBe(false)
    expect(filesTransfer.dropEffect).toBe('copy')
    expect(fireEvent.dragOver(root, { dataTransfer: { types: ['text/plain'], files: [], dropEffect: 'none' } })).toBe(true)
    expect(fireEvent.drop(root, { dataTransfer: filesTransfer })).toBe(false)
    expect(onAddFiles).toHaveBeenCalledWith([dropped])

    const tokenFile = new File(['token'], 'from-token.txt')
    const tokenTransfer = {
      types: [FILE_DRAG_TOKEN_TYPE],
      files: [],
      getData: () => 'token',
    }
    expect(fireEvent.drop(root, { dataTransfer: tokenTransfer })).toBe(false)
    expect(onAddFiles).toHaveBeenCalledWith([tokenFile])
    expect(fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [] } })).toBe(true)
    click.mockRestore()
  })

  it('disables the picker and drops while adding is not permitted', () => {
    const onAddFiles = vi.fn()
    const view = render(<PromptAttachments {...props({ canAdd: false, onAddFiles })} />)
    expect(view.queryByRole('button', { name: 'attachment.add' })).toBeNull()
    const root = view.container.querySelector('[data-prompt-attachments]')!
    const transfer = { types: ['Files'], files: [new File(['x'], 'x.txt')], dropEffect: 'none' }
    expect(fireEvent.dragOver(root, { dataTransfer: transfer })).toBe(true)
    expect(fireEvent.drop(root, { dataTransfer: transfer })).toBe(true)
    expect(onAddFiles).not.toHaveBeenCalled()
  })

  it('renders draft upload states, retries failures, and removes drafts', () => {
    const onRetry = vi.fn()
    const onRemove = vi.fn()
    const items: PromptAttachmentItem[] = [
      draftImage('img-ready', { status: 'ready' }),
      draftImage('img-uploading', { status: 'uploading', loaded: 1, total: 2 }),
      draftImage('img-none'),
      draftFile('file-uploading', { status: 'uploading', loaded: 1, total: 4 }),
      draftFile('file-error', { status: 'error', message: 'failed' }),
      draftImage('img-error', { status: 'error', message: 'failed' }),
    ]
    const view = render(<PromptAttachments {...props({ items, onRetry, onRemove })} />)

    const retryFile = view.getByRole('button', { name: 'file.retry:file-error.txt' })
    fireEvent.click(retryFile)
    expect(onRetry).toHaveBeenCalledWith('file-error')
    const retryImage = view.getByRole('button', { name: 'file.retry:img-error.png' })
    fireEvent.click(retryImage)
    expect(onRetry).toHaveBeenCalledWith('img-error')
    const removeImage = view.getByRole('button', { name: 'image.remove:img-error.png' })
    fireEvent.click(removeImage)
    expect(onRemove).toHaveBeenCalledWith('img-error')
    expect(view.container.querySelectorAll('[aria-busy="true"]')).toHaveLength(1)
  })

  it.each([
    ['MODEL_DOES_NOT_SUPPORT_IMAGES', undefined, 'image.modelUnsupported'],
    ['FILE_NOT_STAGED', undefined, 'file.notStaged'],
    ['IMAGE_TOO_MANY_PIXELS', undefined, 'image.tooManyPixels'],
    ['IMAGE_DIMENSION_TOO_LARGE', limits, 'image.dimensionTooLarge'],
    ['IMAGE_DIMENSION_TOO_LARGE', undefined, 'image.sendFailed'],
    ['INVALID_IMAGE', undefined, 'image.unsupportedType'],
    ['IMAGE_TYPE_MISMATCH', undefined, 'image.unsupportedType'],
    ['TOO_MANY_IMAGES', limits, 'image.tooMany'],
    ['TOO_MANY_IMAGES', undefined, 'image.sendFailed'],
    ['IMAGE_TOO_LARGE', limits, 'image.fileTooLarge'],
    ['IMAGE_TOO_LARGE', undefined, 'image.sendFailed'],
    ['IMAGES_TOO_LARGE', limits, 'image.totalTooLarge'],
    ['IMAGES_TOO_LARGE', undefined, 'image.sendFailed'],
    ['UNKNOWN_REASON', undefined, 'image.sendFailed'],
  ])('explains refused draft image %s with limits=%s', (reason, imageLimits, expected) => {
    const view = render(<PromptAttachments {...props({
      items: [draftImage('refused', { status: 'error', message: 'failed', reason })],
      imageLimits,
    })} />)
    expect(view.getByRole('button', { name: expected })).toBeTruthy()
  })
})
