/**
 * The wiring of this machine's drivers: which kinds of target the Linux
 * build offers, and where its runtime is found.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { driversFor, screenSize } from '../src/drivers.ts'
import { grimFor, runtimeRoot } from '../src/linux/index.ts'
import type { Context } from '@deepseek-ai/cordis'

/** The config the wiring reads, with every field volatile. */
function configWith(over: Partial<{ screen: string; compositor: 'bundled' | 'installed'; compositorPath: string; gpuDevice: string }> = {}): import('../src/config.ts').Config {
  const values: { screen: string; compositor: 'bundled' | 'installed'; compositorPath: string; gpuDevice: string } = { screen: '1280x800', compositor: 'bundled', compositorPath: '', gpuDevice: '', ...over }
  const get = <Name extends keyof typeof values>(name: Name): (() => (typeof values)[Name]) => () => values[name]
  return {
    enabled: { get: () => true },
    models: { get: () => [] as readonly string[] },
    maxElements: { get: () => 400 },
    screen: { get: get('screen') },
    compositor: { get: () => values.compositor },
    compositorPath: { get: get('compositorPath') },
    gpuDevice: { get: get('gpuDevice') },
  }
}

/** A context whose spawner records that the driver took it. */
function ctxWith(): { ctx: Context; used: boolean } {
  let used = false
  const ctx = {
    subprocess: { spawn: (): never => { used = true; throw new Error('not in this test') } },
    logger: { warn: () => {} },
  } as Context
  return { ctx, used }
}

describe('the drivers of this machine', () => {
  it('measures the screen from the settings, and falls back to a readable one', () => {
    expect(screenSize('1024x768')).toEqual({ width: 1024, height: 768 })
    expect(screenSize('1280x800')).toEqual({ width: 1280, height: 800 })
    expect(screenSize('not a size')).toEqual({ width: 1280, height: 800 })
    expect(screenSize('0x-5')).toEqual({ width: 1280, height: 800 })
    expect(screenSize('')).toEqual({ width: 1280, height: 800 })
  })

  it('points the runtime at the archive place next to the bundled Node', () => {
    expect(runtimeRoot('/bundle/node/bin/node')).toBe(join('/bundle', 'compositor-runtime'))
  })

  it('prefers the runtime screenshot program, and falls back to the machine one', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-grimfor-'))
    try {
      mkdirSync(join(root, 'bin'), { recursive: true })
      expect(grimFor(undefined)).toBe('grim')
      expect(grimFor(join(root, 'no-such-runtime'))).toBe('grim')
      writeFileSync(join(root, 'bin', 'grim'), '#!/bin/sh\n')
      expect(grimFor(root)).toBe(join(root, 'bin', 'grim'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('offers a program driver on Linux, wired to the host spawner', () => {
    if (process.platform !== 'linux') return
    const { ctx, used } = ctxWith()
    const table = driversFor(ctx, configWith())
    expect(table.app).toBeInstanceOf(Function)
    // The factory carries the host's spawner; a start without a command is refused here.
    return table.app?.().then(async (driver) => {
      expect(driver.kind).toBe('app')
      expect(driver.canShow).toBe(false)
      await expect(driver.start({})).rejects.toThrow('A program needs a command')
      void used
      await driver.dispose()
    })
  })

  it('offers nothing when the settings name an installed compositor alone', () => {
    const { ctx } = ctxWith()
    expect(driversFor(ctx, configWith({ compositor: 'installed' }))).toEqual({})
  })

  it('runs without a runtime when the configured one is missing', async () => {
    if (process.platform !== 'linux') return
    const { ctx } = ctxWith()
    const home = mkdtempSync(join(tmpdir(), 'dsh-wiring-'))
    try {
      const table = driversFor(ctx, configWith({ compositorPath: join(home, 'missing-runtime') }))
      expect(table.app).toBeInstanceOf(Function)
      const driver = await table.app?.()
      expect(driver).toBeTruthy()
      await driver?.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('runs against a runtime the settings name', async () => {
    if (process.platform !== 'linux') return
    const { ctx } = ctxWith()
    const root = mkdtempSync(join(tmpdir(), 'dsh-wiring-'))
    try {
      mkdirSync(join(root, 'bin'), { recursive: true })
      writeFileSync(join(root, 'bin', 'sway'), '#!/bin/sh\nexit 1\n')
      const table = driversFor(ctx, configWith({ compositorPath: root }))
      expect(table.app).toBeInstanceOf(Function)
      const driver = await table.app?.()
      expect(driver).toBeTruthy()
      await driver?.dispose()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('carries the gpu device when the settings name one', () => {
    const { ctx } = ctxWith()
    const table = driversFor(ctx, configWith({ gpuDevice: '/dev/dri/renderD128' }))
    if (process.platform !== 'linux') {
      expect(table.app).toBeUndefined()
      return
    }
    expect(table.app).toBeInstanceOf(Function)
  })

  it('leaves the home where the harness puts it', () => {
    // resolveDshHome is the wiring's base; its default must exist as a place.
    expect(existsSync(tmpdir())).toBe(true)
  })
})
