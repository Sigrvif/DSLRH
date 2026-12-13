// The maintainer's selftest runner for the Windows box: drives the tree's own
// app-runner driver through its helper selftest (each primitive against
// Notepad, one verdict each) and prints the verdicts.
//
//   node\node.exe run-app-selftest.mjs [tree-dir]
//
// `tree-dir` defaults to the working directory's DSLRH-Windows sibling; the
// helper is compiled on first use into <tree>/dsh-home/app-runner/helper/.
// Nothing else in the harness runs — this is the driver alone.
'use strict'

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const tree = resolve(process.argv[2] ?? join(process.cwd(), '..', 'DSLRH-Windows'))
const exe = join(tree, 'app', 'node_modules', '@deepseek-ai', 'dsh-app-runner', 'lib', 'types', 'win', 'index.js')
const home = join(tree, 'dsh-home', 'app-runner')

if (!existsSync(exe)) {
  console.error(`run-app-selftest: no app-runner at ${exe}`)
  process.exit(2)
}

// The driver's helper talks one JSON line per request over the pipes; the
// adapter below is the whole SubprocessHandle surface the helper uses.
function spawnHandle(spec) {
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...(spec.env ?? {}) } })
  let said = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { said += chunk })
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    control: undefined,
    collected: { stderr: { readFrom: (from) => ({ text: said.slice(from), nextOffset: Math.max(from, said.length), lossy: false }) } },
    terminate: () => { child.kill() },
    waitForExit: async () => true,
    done: new Promise((resolveExit) => { child.once('exit', (code, signal) => resolveExit({ exitCode: code, signal })) }),
  }
}

const { WindowsAppDriver } = await import(pathToFileURL(exe))

const driver = new WindowsAppDriver({
  home,
  spawn: (spec) => spawnHandle(spec),
  log: (line) => console.log(`  log: ${line}`),
  connectTimeoutMs: 60_000,
  opTimeoutMs: 60_000,
})

try {
  mkdirSync(home, { recursive: true })
  console.log('running the helper selftest (Notepad opens and closes; this takes ~15 s)...')
  let verdicts
  let couldNotRun
  try {
    verdicts = await driver.selftest()
  } catch (failure) {
    couldNotRun = failure
  }
  if (couldNotRun !== undefined) {
    console.error(`selftest could not run: ${couldNotRun.message}`)
    process.exitCode = 1
  } else {
    for (const verdict of verdicts) {
      console.log(`${verdict.ok ? 'ok  ' : 'FAIL'}  ${verdict.op.padEnd(8)} ${verdict.note}`)
    }
    if (verdicts.some((one) => !one.ok)) process.exitCode = 1
  }
} finally {
  await driver.dispose().catch(() => {})
}
