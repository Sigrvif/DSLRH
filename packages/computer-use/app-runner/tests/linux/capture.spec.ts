/**
 * The window capture against a scripted screenshot program: the region it is
 * asked for, the bytes it returns, and its failures.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { captureRegion } from '../../src/linux/capture.ts'

/** Writes a scripted program that answers with fixed bytes or a failure. */
function scripted(kind: 'png' | 'empty' | 'silent' | 'partial' | 'error' | 'noise', dir: string): string {
  const path = join(dir, `grim-${kind}`)
  const body = kind === 'png'
    ? '#!/bin/sh\nprintf \'\\x89PNG-fake-bytes\'\n'
    : kind === 'empty'
      ? '#!/bin/sh\nexit 0\n'
      : kind === 'silent'
        ? '#!/bin/sh\nexit 1\n'
        : kind === 'partial'
          ? '#!/bin/sh\nprintf \'\\x89PNG-partial\'\nexit 1\n'
          : kind === 'error'
            ? '#!/bin/sh\necho "cannot use the output" >&2\nexit 1\n'
            : '#!/bin/sh\nprintf \'noise\' >&2\nprintf \'\\x89PNG-partial\'\nexit 1\n'
  writeFileSync(path, body)
  chmodSync(path, 0o755)
  return path
}

describe('the window capture', () => {
  let dir: string

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('asks for the region and returns the PNG bytes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-grim-'))
    scripted('png', dir)
    const args: string[] = []
    writeFileSync(join(dir, 'grim-args'), '#!/bin/sh\nprintf \'%s\\n\' "$@" > ' + join(dir, 'args.txt') + '\nprintf \'\\x89PNG-fake-bytes\'\n')
    chmodSync(join(dir, 'grim-args'), 0o755)
    const bytes = await captureRegion(join(dir, 'grim-args'), { XDG_RUNTIME_DIR: dir }, { x: 3, y: 5, width: 120, height: 80 })
    expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])
    args.push(...execFileSync('cat', [join(dir, 'args.txt')], { encoding: 'utf8' }).trim().split('\n'))
    expect(args).toEqual(['-g', '3,5 120x80', '-'])
  })

  it('refuses an empty capture', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-grim-'))
    await expect(captureRegion(scripted('empty', dir), {}, { x: 0, y: 0, width: 8, height: 8 })).rejects.toThrow('the capture was empty')
  })

  it('reports what the screenshot program says', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-grim-'))
    await expect(captureRegion(scripted('error', dir), {}, { x: 0, y: 0, width: 8, height: 8 })).rejects.toThrow('cannot use the output')
    await expect(captureRegion(scripted('noise', dir), {}, { x: 0, y: 0, width: 8, height: 8 })).rejects.toThrow('noise')
    await expect(captureRegion(scripted('silent', dir), {}, { x: 0, y: 0, width: 8, height: 8 })).rejects.toThrow()
    await expect(captureRegion(scripted('partial', dir), {}, { x: 0, y: 0, width: 8, height: 8 })).rejects.toThrow()
  })

  it('reports a program that cannot run', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-grim-'))
    await expect(captureRegion(join(dir, 'missing'), {}, { x: 0, y: 0, width: 8, height: 8 })).rejects.toThrow()
  })
})
