/** fork(slr-unload): the up-front rule tables. */
import { describe, expect, it } from 'vitest'
import { isGpuCommand, isLongLivedCommand, upFrontReason } from '../src/classify.ts'

describe('command classification', () => {
  it('matches GPU markers as case-insensitive substrings', () => {
    expect(isGpuCommand('blender -b scene.blend', ['blender'])).toBe(true)
    expect(isGpuCommand('nvidia-smi -q', ['nvidia-smi'])).toBe(true)
    expect(isGpuCommand('CUDA_VISIBLE_DEVICES=0 ./app', ['cuda'])).toBe(true)
    expect(isGpuCommand('cargo build --release', ['cuda', 'blender'])).toBe(false)
    expect(isGpuCommand('anything', [])).toBe(false)
  })

  it('matches long-lived markers, which the GPU rule skips', () => {
    expect(isLongLivedCommand('npm run dev', ['dev'])).toBe(true)
    expect(isLongLivedCommand('serve ./dist', ['serve'])).toBe(true)
    expect(isLongLivedCommand('pytest -q', ['serve', 'watch'])).toBe(false)
  })

  it('fires the flag first, then a GPU match that is not long-lived', () => {
    const gpuPatterns = ['blender']
    const skipPatterns = ['watch']
    expect(upFrontReason({ command: 'anything', flagged: true, gpuPatterns, skipPatterns })).toBe('flag')
    expect(upFrontReason({ command: 'blender -b x', flagged: false, gpuPatterns, skipPatterns })).toBe('gpu')
    expect(upFrontReason({ command: 'blender --watch x', flagged: false, gpuPatterns, skipPatterns })).toBeUndefined()
    expect(upFrontReason({ command: 'pytest -q', flagged: false, gpuPatterns, skipPatterns })).toBeUndefined()
  })
})
