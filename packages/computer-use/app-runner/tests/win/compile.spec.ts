/**
 * Compiling the helper on the machine: where the compiler and its assemblies
 * are looked up, what the cache does with an unchanged and a changed source,
 * and every way the machine can be missing a piece.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileHelper, findCsc, findGacDll, findWpfDll, frameworkDir, helperCacheDir, windowsDir } from '../../src/win/compile.ts'
import { HELPER_REFERENCES } from '../../src/win/helper-source.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A Windows directory with the Framework, its GAC and its WPF folder, all present. */
function windir(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-windir-'))
  roots.push(root)
  const framework = join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  mkdirSync(framework, { recursive: true })
  writeFileSync(join(framework, 'csc.exe'), 'compiler')
  for (const name of HELPER_REFERENCES.gac) {
    mkdirSync(join(root, 'Microsoft.NET', 'assembly', 'GAC_MSIL', name, 'v4.0_4.0.0.0__31bf3856ad364e35'), { recursive: true })
    writeFileSync(join(root, 'Microsoft.NET', 'assembly', 'GAC_MSIL', name, 'v4.0_4.0.0.0__31bf3856ad364e35', `${name}.dll`), 'assembly')
  }
  mkdirSync(join(framework, 'WPF'), { recursive: true })
  for (const name of HELPER_REFERENCES.wpf) writeFileSync(join(framework, 'WPF', `${name}.dll`), 'assembly')
  return root
}

/** A 32-bit Framework beside the 64-bit one, to be preferred after it. */
function withBitness32(root: string): void {
  mkdirSync(join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319'), { recursive: true })
}

/** Writes the machine's `csc.exe`: one that behaves as the test says, logging its arguments on one line. */
function csc(root: string, behavior: 'exe' | 'nothing' | 'fail' | 'fail-stdout' | 'fail-silent', log?: string): void {
  const record = log === undefined ? '' : `printf '%s\\n' "$*" >> ${JSON.stringify(log)}\n`
  const body = behavior === 'fail'
    ? `#!/bin/sh\n${record}echo 'error CS0006: metadata file could not be found' >&2\nexit 3\n`
    : behavior === 'fail-stdout'
      ? `#!/bin/sh\n${record}echo 'fatal error in the compiler itself'\nexit 4\n`
      : behavior === 'fail-silent'
        ? `#!/bin/sh\n${record}exit 5\n`
        : behavior === 'nothing'
          ? `#!/bin/sh\n${record}exit 0\n`
          : '#!/bin/sh\nfor a in "$@"; do case "$a" in /out:*) printf \'MZ\' > "${a#/out:}";; esac; done\n' + record + 'exit 0\n'
  const path = join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

describe("the places of the machine's pieces", () => {
  it('prefers the 64-bit Framework, and finds the compiler in it', () => {
    const root = windir()
    expect(frameworkDir(root)).toBe(join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319'))
    expect(findCsc(root)).toBe(join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'))
    withBitness32(root)
    expect(frameworkDir(root)).toBe(join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319'))
  })

  it('falls back to the 32-bit Framework, and finds nothing when neither is there', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-windir32-'))
    roots.push(root)
    withBitness32(root)
    expect(frameworkDir(root)).toBe(join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319'))
    expect(findCsc(join(root, 'nowhere'))).toBeUndefined()
    expect(findCsc(root)).toBeUndefined()
  })

  it('finds the assemblies where the Framework keeps them', () => {
    const root = windir()
    expect(findGacDll(root, 'UIAutomationClient')).toBe(join(root, 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'UIAutomationClient', 'v4.0_4.0.0.0__31bf3856ad364e35', 'UIAutomationClient.dll'))
    expect(findGacDll(root, 'Missing')).toBeUndefined()
    expect(findWpfDll(root, 'WindowsBase')).toBe(join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'WPF', 'WindowsBase.dll'))
    expect(findWpfDll(join(root, 'nowhere'), 'WindowsBase')).toBeUndefined()
  })

  it('takes the Windows directory from the caller, then from the environment', () => {
    expect(windowsDir('/custom')).toBe('/custom')
    expect(windowsDir('')).toBe(process.env.SystemRoot ?? process.env.WINDIR ?? '')
    // Both environment names, in their order, then neither.
    const saved = { systemRoot: process.env.SystemRoot, windir: process.env.WINDIR }
    try {
      process.env.SystemRoot = '/from-systemroot'
      process.env.WINDIR = '/from-windir'
      expect(windowsDir('')).toBe('/from-systemroot')
      delete process.env.SystemRoot
      expect(windowsDir('')).toBe('/from-windir')
      delete process.env.WINDIR
      expect(windowsDir('')).toBe('')
    } finally {
      if (saved.systemRoot === undefined) delete process.env.SystemRoot
      else process.env.SystemRoot = saved.systemRoot
      if (saved.windir === undefined) delete process.env.WINDIR
      else process.env.WINDIR = saved.windir
    }
  })
})

describe('the compile and its cache', () => {
  it('compiles once, keeps the source beside the executable, and skips the second time', async () => {
    const root = windir()
    csc(root, 'exe', join(root, 'argv.log'))
    const home = join(root, 'home')
    const source = 'the helper, as shipped'
    const exe = await compileHelper({ home, windir: root, source })
    expect(exe).toBe(join(helperCacheDir(home, source), 'Helper.exe'))
    expect(readFileSync(exe, 'utf8')).toBe('MZ')
    expect(readFileSync(join(helperCacheDir(home, source), 'Helper.cs'), 'utf8')).toBe(source)
    const argv = readFileSync(join(root, 'argv.log'), 'utf8').trim().split('\n')
    expect(argv).toHaveLength(1)
    expect(argv[0]).toContain('/nologo')
    expect(argv[0]).toContain('/target:winexe')
    expect(argv[0]).toContain('/platform:anycpu')
    expect(argv[0]).toContain(`/r:${join(root, 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'UIAutomationClient', 'v4.0_4.0.0.0__31bf3856ad364e35', 'UIAutomationClient.dll')}`)
    expect(argv[0]).toContain(`/r:${join(root, 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'UIAutomationTypes', 'v4.0_4.0.0.0__31bf3856ad364e35', 'UIAutomationTypes.dll')}`)
    expect(argv[0]).toContain(`/r:${join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'WPF', 'WindowsBase.dll')}`)
    expect(await compileHelper({ home, windir: root, source })).toBe(exe)
    expect(readFileSync(join(root, 'argv.log'), 'utf8').trim().split('\n')).toHaveLength(1)
  })

  it('compiles a changed source again, into its own cache place', async () => {
    const root = windir()
    csc(root, 'exe')
    const home = join(root, 'home')
    const first = await compileHelper({ home, windir: root, source: 'version one' })
    const second = await compileHelper({ home, windir: root, source: 'version two' })
    expect(helperCacheDir(home, 'version one')).not.toBe(helperCacheDir(home, 'version two'))
    expect(first).not.toBe(second)
    expect(readFileSync(join(helperCacheDir(home, 'version two'), 'Helper.cs'), 'utf8')).toBe('version two')
  })

  it("refuses to compile without the machine's compiler", async () => {
    const root = windir()
    await expect(compileHelper({ home: join(root, 'home'), windir: join(root, 'nowhere') })).rejects.toThrow('No C# compiler was found')
  })

  it("refuses to compile without the machine's UI Automation assemblies", async () => {
    const root = windir()
    rmSync(join(root, 'Microsoft.NET', 'assembly', 'GAC_MSIL', 'UIAutomationClient', 'v4.0_4.0.0.0__31bf3856ad364e35', 'UIAutomationClient.dll'))
    csc(root, 'exe')
    await expect(compileHelper({ home: join(root, 'home'), windir: root, source: 's' })).rejects.toThrow('The assembly UIAutomationClient was not found')
  })

  it('refuses to compile without WindowsBase', async () => {
    const root = windir()
    rmSync(join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'WPF', 'WindowsBase.dll'))
    csc(root, 'exe')
    await expect(compileHelper({ home: join(root, 'home'), windir: root, source: 's' })).rejects.toThrow('The assembly WindowsBase was not found beside the compiler')
  })

  it("carries the compiler's own refusal", async () => {
    const root = windir()
    csc(root, 'fail')
    await expect(compileHelper({ home: join(root, 'home'), windir: root, source: 's' })).rejects.toThrow('csc.exe failed: error CS0006')
    // A compiler that speaks on its output, and one that says nothing at all.
    csc(root, 'fail-stdout')
    await expect(compileHelper({ home: join(root, 'home'), windir: root, source: 's2' })).rejects.toThrow('fatal error in the compiler itself')
    csc(root, 'fail-silent')
    await expect(compileHelper({ home: join(root, 'home'), windir: root, source: 's3' })).rejects.toThrow('csc.exe failed')
  })

  it('refuses a compile that ran but produced nothing', async () => {
    const root = windir()
    csc(root, 'nothing')
    await expect(compileHelper({ home: join(root, 'home'), windir: root, source: 's' })).rejects.toThrow('produced no helper executable')
  })

  it('takes a compiler the caller runs itself', async () => {
    const root = windir()
    csc(root, 'nothing')
    const cwdSeen: string[] = []
    const exe = await compileHelper({
      home: join(root, 'home'),
      windir: root,
      source: 'run by the caller',
      exec: async (argv, cwd) => {
        cwdSeen.push(cwd)
        const out = argv.find(one => one.startsWith('/out:'))!
        writeFileSync(out.slice(5), 'MZ')
        return ''
      },
    })
    expect(readFileSync(exe, 'utf8')).toBe('MZ')
    expect(cwdSeen).toEqual([join(helperCacheDir(join(root, 'home'), 'run by the caller'))])
  })
})
