/**
 * PNG encoding over the Node's own zlib: what the Windows helper's raw window
 * pixels need before they can go to the model or the panel. The Linux capture
 * already produces PNG bytes, so this is the only encoder the drivers use.
 * @module
 */

import { deflateSync } from 'node:zlib'

/** The CRC-32 table, built once, little-endian: the polynomial the PNG specification fixes. */
const CRC_TABLE = (() => {
  const table = Buffer.alloc(256 * 4)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table.writeUInt32LE(c >>> 0, n * 4)
  }
  return table
})()

/**
 * The PNG checksum of a byte range.
 * @param data - the bytes to checksum.
 * @param from - the first byte of the range.
 * @param to - the byte after the last of the range.
 * @returns the checksum, as the specification computes it.
 */
export function crc32(data: Uint8Array, from = 0, to = data.length): number {
  const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  let c = 0xffffffff
  for (let i = from; i < to; i++) c = CRC_TABLE.readUInt32LE(((c ^ view.readUInt8(i)) & 0xff) * 4) ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

/** The PNG file's first bytes. */
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * One PNG chunk: its length, its four-letter type, its data, and its checksum.
 * @param type - the chunk type, four ASCII letters.
 * @param data - the chunk's payload.
 * @returns the chunk as bytes.
 */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(head.subarray(4)), 0)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/**
 * Encodes RGBA pixels as a PNG image, one unfiltered scanline after another.
 * @param width - the image's width in pixels.
 * @param height - the image's height in pixels.
 * @param rgba - four bytes per pixel, row by row from the top left.
 * @returns the PNG bytes.
 */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let row = 0; row < height; row++) {
    const at = row * (width * 4 + 1)
    raw[at] = 0
    Buffer.from(rgba.buffer, rgba.byteOffset + row * width * 4, width * 4).copy(raw, at + 1)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Turns the helper's blue-green-red-alpha scanlines into the red-green-blue-alpha
 * order the encoder takes.
 * @param bgra - four bytes per pixel, blue first, as the Windows screen APIs hand them out.
 * @returns the same pixels with the red and blue channels swapped.
 */
export function rgbaFromBgra(bgra: Uint8Array): Uint8Array {
  const source = Buffer.from(bgra.buffer, bgra.byteOffset, bgra.byteLength)
  const rgba = new Uint8Array(source.length)
  for (let at = 0; at + 3 < source.length; at += 4) {
    rgba[at] = source.readUInt8(at + 2)
    rgba[at + 1] = source.readUInt8(at + 1)
    rgba[at + 2] = source.readUInt8(at)
    rgba[at + 3] = source.readUInt8(at + 3)
  }
  return rgba
}

/**
 * Reads an image's size out of a PNG's own header, so a driver that receives
 * finished pictures can report what it got.
 * @param png - the PNG bytes.
 * @returns the width and height the header carries.
 */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  const view = Buffer.from(png)
  const header = 8 + 8
  if (view.length < header + 13 || !view.subarray(0, 8).equals(SIGNATURE) || view.subarray(12, 16).toString('ascii') !== 'IHDR') {
    throw new Error('the picture is not a PNG with a header')
  }
  return { width: view.readUInt32BE(header), height: view.readUInt32BE(header + 4) }
}
