// Windowed front-end for the offline dsh bundle.
//
// Starts the bundle's own dsh web server with --no-open (so the system
// browser is never used), waits for it to print its token URL, and opens
// that page in the bundle's bundled LibreWolf browser running with its own
// profile and -no-remote: fully independent of any installed browser and of
// any running browser instance. Closing the browser window stops the dsh
// server; if the server dies on its own, the browser is closed with an
// error printed here and to dsh-home/gui.log.
//
// Extra command-line arguments are forwarded to the dsh web command
// (e.g. dsh-gui --port 8080). DSH_GUI_BROWSER overrides the browser
// executable (used by the bundle's own tests).
//
// fork(context-editor): `--instance <name>` (or DSH_GUI_INSTANCE) gives a
// test instance its own browser profile under browser-profiles/<name>, tags
// its server command line with the instance and DSH_HOME, and strips the flag
// before forwarding to dsh. Stale-server cleanup only ever stops a server
// that belongs to this DSH_HOME, bundle, and port.
'use strict'

const { spawn, spawnSync } = require('child_process')
const net = require('net')
const path = require('path')
const fs = require('fs')

const isWin = process.platform === 'win32'
const bundleRoot = path.resolve(__dirname, '..')
const nodeBin = isWin
  ? path.join(bundleRoot, 'node', 'node.exe')
  : path.join(bundleRoot, 'node', 'bin', 'node')
// The deploy closure puts the CLI entry at app/lib/bin.js; the npm-tree
// layout keeps it at app/node_modules/@deepseek-ai/dsh/lib/bin.js. Accept both.
const dshBinDeploy = path.join(bundleRoot, 'app', 'lib', 'bin.js')
const dshBinNpm = path.join(bundleRoot, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const dshBin = fs.existsSync(dshBinDeploy) ? dshBinDeploy : dshBinNpm
const defaultBrowserBin = isWin
  ? path.join(bundleRoot, 'browser', 'librewolf', 'LibreWolf', 'librewolf.exe')
  : path.join(bundleRoot, 'browser', 'librewolf', 'AppRun')
const browserBin = process.env.DSH_GUI_BROWSER || defaultBrowserBin
// The dsh CLI signature inside a command line; matches absolute and
// relative, forward- and back-slashed spellings of either layout's entry.
const DSH_CMDLINE = /(@deepseek-ai[/\\]dsh[/\\]lib|app[/\\]lib)[/\\]bin\.js/

let server = null
let browser = null
let url = null
let quitting = false

// Everything the server prints goes to gui.log next to the data folder, so
// a failed start can be diagnosed after the fact.
const homeDir = path.resolve(process.env.DSH_HOME || path.join(bundleRoot, 'dsh-home'))
const logFile = path.join(homeDir, 'gui.log')
const pidFile = path.join(homeDir, 'gui.pid')
function log(line) {
  // The window stays open for the lifetime of the session, so it doubles as
  // the live log: mirror every line to the console as well as the file.
  try { process.stdout.write(line + '\n') } catch (err) { /* console gone */ }
  try { fs.appendFileSync(logFile, line + '\n') } catch (err) { /* read-only home */ }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pidAlive(pid) {
  try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' }
}

// Read a process's command line (or Node's --title, which replaces it on
// Linux) so stale-server checks can prove bundle, port, and DSH_HOME.
function processCommandLine(pid) {
  if (isWin) {
    const out = spawnSync('powershell', ['-NoProfile', '-Command',
      "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "').CommandLine"],
      { windowsHide: true, encoding: 'utf8', timeout: 15000 })
    const text = String(out.stdout || '').trim()
    return text === '' ? undefined : text
  }
  try {
    return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' ').trim()
  } catch (err) { return undefined }
}

function normalizedPathText(text) {
  return isWin ? text.replace(/\\/g, '/').toLowerCase() : text
}

function commandLineTargetsThisBundle(cmdline) {
  return normalizedPathText(cmdline).includes(normalizedPathText(dshBin))
}

function commandLinePort(cmdline) {
  const eq = cmdline.match(/--port=(\d+)/)
  if (eq !== null) return Number(eq[1])
  const spaced = cmdline.match(/--port\s+(\d+)/)
  if (spaced !== null) return Number(spaced[1])
  return 3080
}

function pidMatchesHome(pid, cmdline) {
  const normalized = normalizedPathText(cmdline)
  if (normalized.includes(normalizedPathText(homeDir))) return true
  if (isWin) return false
  try {
    const entries = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0')
    const entry = entries.find(value => value.startsWith('DSH_HOME='))
    if (entry === undefined) return false
    return normalizedPathText(path.resolve(entry.slice('DSH_HOME='.length))) === normalizedPathText(homeDir)
  } catch (err) { return false }
}

// Only ever signal a process that is really a dsh server of THIS bundle,
// DSH_HOME, and target port, so a recycled pid or another instance is left
// alone.
function serverMatches(pid, port) {
  if (!pidAlive(pid)) return false
  const cmdline = processCommandLine(pid)
  if (cmdline === undefined || !commandLineTargetsThisBundle(cmdline)) return false
  if (commandLinePort(cmdline) !== port) return false
  return pidMatchesHome(pid, cmdline)
}

// dsh server processes of this bundle found by command line. Used only when
// the port is busy and the pidfile cannot account for it.
function findServerPids() {
  if (isWin) {
    const out = spawnSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*app*lib*bin.js*' } | ForEach-Object { $_.ProcessId }"],
      { windowsHide: true, encoding: 'utf8' })
    return String(out.stdout || '').split(/\s+/).map(Number).filter(Number.isInteger)
  }
  const pids = []
  try {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue
      try {
        if (DSH_CMDLINE.test(fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8'))) {
          pids.push(Number(entry))
        }
      } catch (err) { /* not ours to read */ }
    }
  } catch (err) { /* /proc unreadable */ }
  return pids
}

function portBusy(port) {
  return new Promise((resolve) => {
    const probe = net.connect({ port, host: '127.0.0.1' })
    probe.once('connect', () => { probe.destroy(); resolve(true) })
    probe.once('error', () => resolve(false))
  })
}

// The port the web command will bind, from an optional --port argument.
function targetPort(extraArgs) {
  for (let i = 0; i < extraArgs.length - 1; i++) {
    if (extraArgs[i] === '--port') return Number(extraArgs[i + 1]) || 3080
  }
  const eq = extraArgs.find((a) => a.startsWith('--port='))
  return (eq && Number(eq.slice(7))) || 3080
}

// If a previous run died without stopping its server (crash, power loss),
// that server still holds the port and a fresh one cannot bind. Stop it
// first, like SLR Runtime's --stop. The pidfile names the server we last
// started; the fallback scan must still prove this bundle, port, and home.
async function stopStaleServer(extraArgs) {
  const port = targetPort(extraArgs)
  if (!(await portBusy(port))) return
  const pids = new Set()
  try {
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10)
    if (Number.isInteger(pid) && pid > 1 && serverMatches(pid, port)) pids.add(pid)
  } catch (err) { /* no usable pidfile */ }
  if (pids.size === 0) {
    for (const pid of findServerPids()) {
      if (serverMatches(pid, port)) pids.add(pid)
    }
  }
  if (pids.size === 0) {
    log('port ' + port + ' is busy but no stale dsh server of this DSH_HOME and bundle was found; not stopping anything')
    return
  }
  for (const pid of pids) {
    log('stopping stale dsh server from an earlier run (pid ' + pid + ')')
    try {
      if (isWin) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
      else process.kill(pid, 'SIGTERM')
    } catch (err) { log('stale-stop failed: ' + err) }
  }
  for (let i = 0; i < 20 && [...pids].some(pidAlive); i++) await sleep(250)
}

const INSTANCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

// Parse launcher-only options and return the arguments forwarded to dsh.
function launcherArgs(argv) {
  let instance = process.env.DSH_GUI_INSTANCE || undefined
  const forwarded = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--instance') {
      instance = argv[++index]
      if (instance === undefined) return { error: '--instance requires a name' }
      continue
    }
    if (arg !== undefined && arg.startsWith('--instance=')) {
      instance = arg.slice('--instance='.length)
      continue
    }
    if (arg !== undefined) forwarded.push(arg)
  }
  if (instance !== undefined && !INSTANCE_NAME.test(instance)) {
    return { error: 'invalid instance name "' + instance + '" (use 1-32 letters, digits, dot, dash, or underscore)' }
  }
  return { instance, forwarded }
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  if (isWin) {
    // Node's kill on Windows terminates only the direct process; the tree
    // kill reaches the helpers both dsh and the browser spawn.
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true })
  } else {
    try { proc.kill('SIGTERM') } catch (err) { /* already gone */ }
  }
}

function shutdown(code) {
  if (quitting) return
  quitting = true
  killTree(browser)
  killTree(server)
  // A debugging port only this run's browser held is not worth trusting again.
  try { fs.unlinkSync(path.join(homeDir, 'app-runner', 'browser-port')) } catch (err) { /* none was written */ }
  // Give graceful shutdowns a moment, then exit regardless.
  const exitNow = () => process.exit(code)
  const guard = setTimeout(exitNow, 5000)
  guard.unref()
  const gone = () => {
    if (server === null && browser === null) { clearTimeout(guard); exitNow() }
    else setTimeout(gone, 200)
  }
  gone()
}

function fail(title, message) {
  // log() mirrors to the console; a second stderr write would duplicate it.
  log('dsh-gui error: ' + title + ' - ' + message)
  shutdown(1)
}

async function start() {
  const env = Object.assign({}, process.env)
  if (!env.DSH_HOME) env.DSH_HOME = homeDir
  if (!env.DSH_TELEMETRY_DISABLED) env.DSH_TELEMETRY_DISABLED = '1'
  const parsed = launcherArgs(process.argv.slice(2))
  if (parsed.error !== undefined) {
    fail('Invalid instance option', parsed.error)
    return
  }
  const instance = parsed.instance
  const extraArgs = parsed.forwarded
  if (instance !== undefined) env.DSH_GUI_INSTANCE = instance
  const profileDir = instance === undefined
    ? path.join(homeDir, 'browser-profile')
    : path.join(homeDir, 'browser-profiles', instance)

  await stopStaleServer(extraArgs)
  if (await portBusy(targetPort(extraArgs))) {
    fail('Port ' + targetPort(extraArgs) + ' is already in use',
      'Another process owns it; dsh-gui only stops a stale server of this DSH_HOME. Use a free --port for a separate instance.')
    return
  }

  log('--- dsh-gui starting ' + new Date().toISOString() + (instance === undefined ? '' : ' [instance ' + instance + ']') + ' ---')
  const serverArgs = [dshBin, 'web', '--no-open', ...extraArgs]
  const title = [nodeBin, ...serverArgs,
    '[dslrh home=' + homeDir + (instance === undefined ? '' : ' instance=' + instance) + ']'].join(' ')
  server = spawn(nodeBin, ['--title=' + title, ...serverArgs], {
    env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let out = ''
  server.stdout.setEncoding('utf8')
  server.stdout.on('data', (chunk) => {
    out += chunk
    log(chunk.trimEnd())
    const found = out.match(/dsh web: (https?:\/\/\S+)/)
    if (found && !url) {
      url = found[1]
      // The server is confirmed serving: now a launcher crash is
      // recoverable, because the pidfile names a live server.
      try { fs.writeFileSync(pidFile, String(server.pid)) } catch (err) { /* best effort */ }
      openBrowser(url, profileDir, env)
    }
  })
  server.stderr.setEncoding('utf8')
  server.stderr.on('data', (chunk) => log('[stderr] ' + chunk.trimEnd()))
  server.on('error', (err) => fail('Could not start the bundled dsh server', String(err)))
  server.on('exit', (code, signal) => {
    server = null
    if (quitting) return
    fail(url ? 'The dsh server stopped unexpectedly' : 'The dsh server exited before it was ready',
      'Exit code ' + code + ', signal ' + signal + '.\nDetails are in ' + logFile)
  })
  // A server that never reports its URL (hung profile init, disk full...).
  setTimeout(() => { if (!url && !quitting) fail('Timed out waiting for the dsh server', 'Details are in ' + logFile) }, 60000)

  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))
}

function openBrowser(target, profileDir, env) {
  // The browser refuses to load a profile directory that does not exist
  // ("profile cannot be loaded"), so create it first; an empty directory
  // initializes a fresh profile.
  try {
    fs.mkdirSync(profileDir, { recursive: true })
    fs.accessSync(profileDir, fs.constants.W_OK)
  } catch (err) {
    fail('Could not prepare the browser profile directory',
      String(err) + ' (' + profileDir + '). Check that the folder is\n' +
      'writable, or point DSH_HOME somewhere writable and restart.')
    return
  }
  // Install this bundle's userChrome override (bundle/browser/userChrome.css,
  // quiets the red remote-control stripes over the URL bar; the robot cue
  // stays). Copied on every start, so a refreshed bundle keeps existing
  // profiles current. Best effort: a failed copy leaves the stock Firefox
  // look, which is only cosmetic.
  try {
    const chromeDir = path.join(profileDir, 'chrome')
    fs.mkdirSync(chromeDir, { recursive: true })
    fs.copyFileSync(path.join(__dirname, 'userChrome.css'), path.join(chromeDir, 'userChrome.css'))
  } catch (err) {
    log('dsh-gui: could not install the browser style override: ' + err)
  }
  // When the app tools have asked for browser control (the marker the plugin
  // writes under DSH_HOME/app-runner), the browser starts with a debugging
  // port and the chosen port is written back for the page driver to attach
  // to. The port is a loopback listener only, and Firefox refuses WebSocket
  // handshakes that carry an Origin header, so a page in this browser cannot
  // drive it.
  const args = ['-no-remote', '-profile', profileDir, '--new-window', target]
  let withDebug = Promise.resolve(args)
  const portRequest = path.join(homeDir, 'app-runner', 'browser-port.requested')
  if (fs.existsSync(portRequest)) {
    withDebug = freePort().then((port) => {
      fs.mkdirSync(path.join(homeDir, 'app-runner'), { recursive: true })
      fs.writeFileSync(path.join(homeDir, 'app-runner', 'browser-port'), String(port))
      log('browser: debugging port ' + port + ' (the Apps tools attach to this browser)')
      return ['-no-remote', '-profile', profileDir, '--remote-debugging-port', String(port), '--new-window', target]
    }, (err) => {
      log('dsh-gui: could not choose a debugging port: ' + err)
      return args
    })
  }
  withDebug.then((finalArgs) => {
    log('browser: ' + browserBin + ' ' + finalArgs.join(' '))
    browser = spawn(browserBin, finalArgs, { env, stdio: 'ignore', windowsHide: true })
    browser.on('error', (err) => fail('Could not start the bundled browser', String(err)))
    browser.on('exit', () => {
      browser = null
      if (quitting) return
      // The spawned process may have been a launcher stub that handed off to a
      // second browser process (observed on Windows) — its exit is not the
      // window closing. Wait until no LibreWolf process is using this bundle's
      // profile, then stop the server and leave cleanly.
      const recheck = () => {
        if (quitting) return
        browserStillRunning(profileDir, (running) => {
          if (running) { setTimeout(recheck, 2000); return }
          shutdown(0)
        })
      }
      recheck()
    })
  })
}

// A port that is free right now, for the browser to be asked to listen on.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('listening', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1')
  })
}

// Whether any LibreWolf process still references this bundle's browser
// profile. Best-effort: a missing process-list tool reports "not running",
// which keeps the previous quit-on-browser-exit behavior.
function browserStillRunning(profileDir, callback) {
  try {
    if (isWin) {
      const like = profileDir.replace(/'/g, "''")
      const out = spawnSync('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='librewolf.exe'\" | Where-Object { $_.CommandLine -like '*" + like + "*' } | Measure-Object | Select-Object -ExpandProperty Count"],
        { windowsHide: true, encoding: 'utf8', timeout: 15000 })
      const count = Number(String(out.stdout || '').trim())
      callback(Number.isInteger(count) && count > 0)
      return
    }
    const out = spawnSync('pgrep', ['-f', profileDir], { encoding: 'utf8', timeout: 15000 })
    callback(out.status === 0)
  } catch (err) {
    callback(false)
  }
}

start()
