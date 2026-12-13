/**
 * The window capture of the private desktop: the region of one target as PNG
 * bytes, taken with the compositor's screenshot program from the same socket
 * the desktop runs on.
 * @module
 */

import { execFile } from 'node:child_process'

/** A rectangle in workspace pixels. */
export interface Region {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** The most PNG bytes one capture may bring home. */
const MAX_PNG_BYTES = 48 * 1024 * 1024

/**
 * The PNG bytes of one region of the desktop.
 * @param grim - the screenshot program's path.
 * @param env - the desktop's environment: its `XDG_RUNTIME_DIR` and `WAYLAND_DISPLAY`.
 * @param region - the rectangle to capture.
 * @returns the PNG bytes.
 */
export function captureRegion(grim: string, env: NodeJS.ProcessEnv, region: Region): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    execFile(grim, ['-g', `${region.x},${region.y} ${region.width}x${region.height}`, '-'], {
      env,
      encoding: 'buffer',
      maxBuffer: MAX_PNG_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const why = stderr.toString().trim()
      if (stdout.length === 0) {
        reject(new Error(why.length > 0 ? why : error === null ? 'the capture was empty' : error.message))
        return
      }
      if (error !== null) {
        reject(new Error(why.length > 0 ? why : error.message))
        return
      }
      resolve(new Uint8Array(stdout))
    })
  })
}
