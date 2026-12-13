/**
 * Compiling the Windows helper on the machine itself: the machine's own
 * `csc.exe` (.NET Framework, present on every Windows 10), the machine's own
 * UI Automation assemblies, and one cache directory per source text under
 * the harness home. Nothing is downloaded; the archive ships only the source.
 * @module
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HELPER_REFERENCES, HELPER_SOURCE } from './helper-source.ts'

/** The Framework version directory every Windows 10 carries. */
const FRAMEWORK_VERSION = 'v4.0.30319'

/** The GAC folder the Framework 4 reference assemblies sit under. */
const GAC_FOLDER = 'v4.0_4.0.0.0__31bf3856ad364e35'

/** The executable the compile produces, inside the cache directory. */
const HELPER_EXE = 'Helper.exe'

/** What compiling needs; every field has a machine default, tests name their own. */
export interface HelperCompileOptions {
  /** Where the cache lives — the harness home's `app-runner` place. */
  readonly home: string
  /** The Windows directory; `%SystemRoot%` when left out. */
  readonly windir?: string
  /** The C# source; the text this package ships when left out. */
  readonly source?: string
  /** Runs the compiler; the machine's own exec when left out. */
  readonly exec?: (argv: readonly string[], cwd: string) => Promise<string>
}

/**
 * The Windows directory.
 * @param explicit - the directory named by the caller, when there is one.
 * @returns the named directory, or the environment's system root, or nothing.
 */
export function windowsDir(explicit?: string): string {
  if (explicit !== undefined && explicit.length > 0) return explicit
  if (process.env.SystemRoot !== undefined) return process.env.SystemRoot
  if (process.env.WINDIR !== undefined) return process.env.WINDIR
  return ''
}

/**
 * The Framework directory, where `csc.exe` and the WPF folder live.
 * @param windir - the Windows directory.
 * @returns the 64-bit Framework directory, or the 32-bit one, or nothing.
 */
export function frameworkDir(windir: string): string | undefined {
  for (const bitness of ['Framework64', 'Framework']) {
    const candidate = join(windir, 'Microsoft.NET', bitness, FRAMEWORK_VERSION)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * The compiler of the machine's own .NET Framework.
 * @param windir - the Windows directory.
 * @returns `csc.exe`'s path, or nothing when this machine has no Framework.
 */
export function findCsc(windir: string): string | undefined {
  const framework = frameworkDir(windir)
  if (framework === undefined) return undefined
  const csc = join(framework, 'csc.exe')
  return existsSync(csc) ? csc : undefined
}

/**
 * One of the Framework's assemblies, out of the global assembly cache.
 * @param windir - the Windows directory.
 * @param name - the assembly's simple name, as the GAC stores it.
 * @returns the assembly's path, or nothing when this machine does not carry it.
 */
export function findGacDll(windir: string, name: string): string | undefined {
  const dll = join(windir, 'Microsoft.NET', 'assembly', 'GAC_MSIL', name, GAC_FOLDER, `${name}.dll`)
  return existsSync(dll) ? dll : undefined
}

/**
 * One of the Framework's assemblies, out of the WPF folder beside `csc.exe`.
 * @param windir - the Windows directory.
 * @param name - the assembly's simple name.
 * @returns the assembly's path, or nothing when this machine does not carry it.
 */
export function findWpfDll(windir: string, name: string): string | undefined {
  const framework = frameworkDir(windir)
  if (framework === undefined) return undefined
  const dll = join(framework, 'WPF', `${name}.dll`)
  return existsSync(dll) ? dll : undefined
}

/**
 * Runs one program to completion and takes its output.
 * @param argv - the program and its arguments.
 * @param cwd - the directory to run it in.
 * @returns the program's output.
 */
function machineExec(argv: readonly [string, ...string[]], cwd: string): Promise<string> {
  const [program, ...args] = argv
  return new Promise((resolve, reject) => {
    execFile(program, args, { cwd, timeout: 180_000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) {
        const said = stderr.trim() || stdout.trim() || error.message
        reject(new Error(`${program} failed: ${said}`))
      } else resolve(stdout)
    })
  })
}

/**
 * The cache directory of one source text: a hash of the text, so a changed
 * helper recompiles and an unchanged one does not.
 * @param home - the harness home's `app-runner` place.
 * @param source - the C# text.
 * @returns the directory the compiled helper lives in.
 */
export function helperCacheDir(home: string, source: string): string {
  return join(home, 'helper', createHash('sha256').update(source).digest('hex'))
}

/**
 * Compiles the helper, or finds the one this source already produced. The
 * source is written next to the executable, so the machine runs code it can
 * read before it runs it.
 * @param options - where the cache lives, and, for tests, where the Framework sits and what runs the compiler.
 * @returns the helper executable's path.
 */
export async function compileHelper(options: HelperCompileOptions): Promise<string> {
  const source = options.source ?? HELPER_SOURCE
  const windir = windowsDir(options.windir)
  const dir = helperCacheDir(options.home, source)
  const exe = join(dir, HELPER_EXE)
  if (existsSync(exe)) return exe
  const csc = findCsc(windir)
  if (csc === undefined) throw new Error(`No C# compiler was found under ${windir || 'the Windows directory'}; the helper cannot be compiled.`)
  const references: string[] = []
  for (const name of HELPER_REFERENCES.gac) {
    const dll = findGacDll(windir, name)
    if (dll === undefined) throw new Error(`The assembly ${name} was not found in the machine's assembly cache; the helper cannot be compiled.`)
    references.push(`/r:${dll}`)
  }
  for (const name of HELPER_REFERENCES.wpf) {
    const dll = findWpfDll(windir, name)
    if (dll === undefined) throw new Error(`The assembly ${name} was not found beside the compiler; the helper cannot be compiled.`)
    references.push(`/r:${dll}`)
  }
  mkdirSync(dir, { recursive: true })
  const cs = join(dir, 'Helper.cs')
  writeFileSync(cs, source)
  const argv: [string, ...string[]] = [csc, '/nologo', '/target:winexe', '/platform:anycpu', `/out:${exe}`, ...references, cs]
  const run = options.exec !== undefined ? options.exec : machineExec
  await run(argv, dir)
  if (!existsSync(exe)) throw new Error('The compiler ran but produced no helper executable.')
  return exe
}
