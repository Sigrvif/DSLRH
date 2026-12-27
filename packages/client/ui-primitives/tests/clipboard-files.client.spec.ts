// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { readClipboardFiles } from '../src/clipboard.ts'

function item(
  file: File | null,
  entry?: (() => { isDirectory: boolean } | null) | null,
): object {
  return {
    kind: 'file',
    getAsFile: () => file,
    ...(entry === undefined ? {} : { webkitGetAsEntry: entry }),
  }
}

describe('readClipboardFiles', () => {
  it('returns no files without clipboard data', () => {
    expect(readClipboardFiles(null)).toEqual({ files: [], directories: new Set() })
    expect(readClipboardFiles(undefined)).toEqual({ files: [], directories: new Set() })
  })

  it('extracts file items in order and identifies directory entries', () => {
    const first = new File(['one'], 'one.png', { type: 'image/png' })
    const folder = new File([], 'folder')
    const unresolved = new File(['two'], 'two.txt')
    const dataTransfer = {
      items: [
        { kind: 'string', getAsFile: () => null },
        item(first, () => ({ isDirectory: false })),
        item(null),
        item(folder, () => ({ isDirectory: true })),
        item(unresolved, () => null),
        item(new File(['three'], 'three.txt')),
      ],
    }
    const result = readClipboardFiles(dataTransfer as never)
    expect(result.files.map(file => file.name)).toEqual(['one.png', 'folder', 'two.txt', 'three.txt'])
    expect(result.directories).toEqual(new Set([folder]))
  })
})
