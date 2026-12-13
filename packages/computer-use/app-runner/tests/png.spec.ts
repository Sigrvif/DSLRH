/**
 * The PNG encoder: the bytes it writes, row by row, against the format's own
 * definitions — signature, header, an IDAT that inflates back to the exact
 * pixels, and checksums recomputed here the slow way. One pixel, a wide odd
 * row, and the helper's byte order.
 */
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { crc32, encodePng, pngSize, rgbaFromBgra } from '../src/png.ts'

/** The PNG checksum recomputed without the table, for the cross-check. */
function slowCrc(data: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff
  for (let i = from; i < to; i++) {
    c ^= data[i]!
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  return (c ^ 0xffffffff) >>> 0
}

/** The chunks of a PNG, each split into its type and payload. */
function chunks(png: Uint8Array): { type: string; data: Uint8Array }[] {
  const found: { type: string; data: Uint8Array }[] = []
  let at = 8
  while (at < png.length) {
    const view = Buffer.from(png)
    const length = view.readUInt32BE(at)
    const type = Buffer.from(png.subarray(at + 4, at + 8)).toString('ascii')
    const data = png.subarray(at + 8, at + 8 + length)
    // The chunk's checksum covers its type and its payload together.
    expect(view.readUInt32BE(at + 8 + length)).toBe(slowCrc(png, at + 4, at + 8 + length))
    found.push({ type, data })
    at += 8 + length + 4
  }
  return found
}

describe('the PNG encoder', () => {
  it('writes the signature, the header, and one scanline per row', () => {
    const png = encodePng(2, 2, Uint8Array.from([1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]))
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const parts = chunks(png)
    expect(parts.map(part => part.type)).toEqual(['IHDR', 'IDAT', 'IEND'])
    const header = Buffer.from(parts[0]!.data)
    expect(header.readUInt32BE(0)).toBe(2)
    expect(header.readUInt32BE(4)).toBe(2)
    expect([header[8], header[9], header[10], header[11], header[12]]).toEqual([8, 6, 0, 0, 0])
    const raw = inflateSync(parts[1]!.data)
    // Each row starts with its filter byte, then the four bytes of every pixel.
    expect([...raw]).toEqual([0, 1, 2, 3, 255, 4, 5, 6, 255, 0, 7, 8, 9, 255, 10, 11, 12, 255])
    expect(parts[2]!.data.length).toBe(0)
  })

  it('carries a row that is not a multiple of four bytes', () => {
    const pixels = new Uint8Array(5 * 4 * 2)
    for (let at = 0; at < pixels.length; at++) pixels[at] = at % 251
    const png = encodePng(5, 2, pixels)
    const raw = inflateSync(chunks(png)[1]!.data)
    expect(raw.length).toBe(2 * (5 * 4 + 1))
    expect([...raw.subarray(1, 1 + 20)]).toEqual([...pixels.subarray(0, 20)])
    expect([...raw.subarray(22)]).toEqual([...pixels.subarray(20)])
  })

  it('is one row for a single pixel', () => {
    const png = encodePng(1, 1, Uint8Array.from([250, 251, 252, 253]))
    const raw = inflateSync(chunks(png)[1]!.data)
    expect([...raw]).toEqual([0, 250, 251, 252, 253])
  })

  it('computes the same checksum as the slow definition', () => {
    const data = Uint8Array.from([0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
    expect(crc32(data)).toBe(slowCrc(data, 0, data.length))
    expect(crc32(data, 4, 8)).toBe(slowCrc(data, 4, 8))
  })

  it('swaps the screen byte order into the encoder\'s', () => {
    expect([...rgbaFromBgra(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]))]).toEqual([3, 2, 1, 4, 7, 6, 5, 8])
  })
})

describe('the size reader', () => {
  it('reads the header of its own output, and refuses anything else', () => {
    const png = encodePng(7, 3, new Uint8Array(7 * 3 * 4))
    expect(pngSize(png)).toEqual({ width: 7, height: 3 })
    expect(() => pngSize(png.subarray(0, 10))).toThrow('not a PNG with a header')
    const wrong = Uint8Array.from(png)
    wrong[0] = 0
    expect(() => pngSize(wrong)).toThrow('not a PNG with a header')
    expect(() => pngSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]))).toThrow('not a PNG with a header')
  })
})
