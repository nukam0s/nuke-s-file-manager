// Electron main process: hosts the local HTTP backend and renders it in a native window.

// ---------------------------------------------------------------------------
// ELECTRON_RUN_AS_NODE resilience guard
// ---------------------------------------------------------------------------
// Some shells, CI images and endpoint-management agents export
// ELECTRON_RUN_AS_NODE=1 at machine/session level. In that mode the Electron
// binary boots as plain Node: `require('electron')` is no longer intercepted and
// resolves to the npm shim, i.e. a *string* (the binary path) instead of the API
// object. Destructuring `app` then yields undefined and the process dies before
// any window exists — the app "starts and silently disappears".
//
// IMPORTANT: `process.versions.electron` is still populated in Node mode, so it
// cannot be used as the detector. Requiring the module and inspecting the result
// is the only reliable signal.
const ELECTRON_RELAUNCH_SENTINEL = 'NUKE_FM_ELECTRON_RELAUNCH'

function loadElectronApi() {
  try {
    const loaded = require('electron')
    return loaded && typeof loaded === 'object' && loaded.app ? loaded : null
  } catch {
    return null
  }
}

function resolveElectronBinary() {
  try {
    const resolved = require('electron')
    // Node mode: the shim exports the absolute path of the Electron binary.
    if (typeof resolved === 'string' && resolved.length > 0) return resolved
  } catch {
    // Packaged app without node_modules: fall through to the running binary.
  }
  // A packaged build is already running from its Electron executable.
  return process.execPath
}

const electronApi = loadElectronApi()

if (!electronApi) {
  const { spawn } = require('node:child_process')
  const nodePath = require('node:path')

  if (process.env[ELECTRON_RELAUNCH_SENTINEL] === '1') {
    // Second pass still has no Electron API: the relaunch target is not a real
    // Electron runtime. Fail loudly instead of looping forever.
    console.error('[nuke-fm] relaunch did not yield an Electron runtime; aborting.')
    process.exit(1)
  }

  const electronBinary = resolveElectronBinary()
  const childEnv = { ...process.env }
  // NOTE: Electron treats this variable as presence-based, so an empty string
  // would still trigger Node mode — the key must be removed entirely.
  delete childEnv.ELECTRON_RUN_AS_NODE
  childEnv[ELECTRON_RELAUNCH_SENTINEL] = '1'

  // Electron needs the *app root* (the folder holding package.json), i.e. the
  // parent of this `electron/` directory — not __dirname itself.
  const appRoot = nodePath.resolve(__dirname, '..')

  const child = spawn(electronBinary, [appRoot, ...process.argv.slice(2)], {
    env: childEnv,
    detached: false,
    stdio: 'inherit',
    windowsHide: false,
  })

  child.on('error', (error) => {
    console.error('[nuke-fm] failed to relaunch under Electron:', error)
    process.exit(1)
  })

  // App lifetime follows the child so launchers observe a meaningful exit code.
  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code === null ? 0 : code)
  })

  // Stop executing this module; the relaunched child owns the app from here on.
  return
}

const fsSync = require('node:fs')
const nodePath = require('node:path')
const { spawn } = require('node:child_process')

const { app, BrowserWindow, Menu, dialog } = electronApi

const { createAppServer } = require('../build/server.cjs')

let serverHandle = null
let mainWindow = null

// A backend that never answers is indistinguishable from "the app did not start":
// the window paints an empty page and the process looks dead. Poll the health
// route before creating the window so the failure is reported instead of hidden.
async function waitForBackendHealth(baseUrl, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}api/health`, {
        signal: AbortSignal.timeout(2_000),
      })
      if (response.ok) return true
    } catch {
      // Backend not reachable yet (or blocked); keep polling until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

// --- single instance ---------------------------------------------------------
// A second launch must not spawn a duplicate server + window, so the first
// instance takes an OS-level singleton. The problem: a wedged instance (stuck in
// a kernel filesystem call) keeps that singleton forever while its backend never
// answers, making every further launch quit instantly — the user sees "nothing
// happens" when double-clicking the launcher.
//
// The runtime record below lets a new launch distinguish a *healthy* owner (quit
// and focus it) from a *dead* one (start anyway in a private userData directory,
// which gives the process its own singleton).
const RECOVERY_USERDATA_ENV = 'NUKE_FM_ISOLATED_USERDATA'
const defaultUserData = app.getPath('userData')
const runtimeRecordPath = nodePath.join(defaultUserData, 'runtime.json')

function readRuntimeRecord() {
  try {
    return JSON.parse(fsSync.readFileSync(runtimeRecordPath, 'utf8'))
  } catch {
    return null
  }
}

function writeRuntimeRecord(record) {
  try {
    fsSync.mkdirSync(defaultUserData, { recursive: true })
    fsSync.writeFileSync(runtimeRecordPath, JSON.stringify(record))
  } catch {
    // A read-only profile must never prevent the app from starting.
  }
}

function clearRuntimeRecord() {
  try {
    fsSync.unlinkSync(runtimeRecordPath)
  } catch {
    // Already gone.
  }
}

async function isRecordedInstanceHealthy(record) {
  if (!record || !Number.isInteger(record.port)) return false
  try {
    const response = await fetch(`http://127.0.0.1:${record.port}/api/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    return response.ok
  } catch {
    return false
  }
}

function relaunchIsolated() {
  const childEnv = { ...process.env, [RECOVERY_USERDATA_ENV]: '1' }
  const child = spawn(process.execPath, [app.getAppPath(), ...process.argv.slice(2)], {
    env: childEnv,
    detached: false,
    stdio: 'inherit',
    windowsHide: false,
  })
  child.on('error', (error) => {
    console.error('[nuke-fm] failed to relaunch in an isolated profile:', error)
    process.exit(1)
  })
  child.on('exit', (code) => process.exit(code === null ? 0 : code))
}

/// Returns 'owned' (this process runs the app), 'duplicate' (a working instance
/// already does) or 'stale' (the singleton is held by an unresponsive instance).
async function acquireInstance() {
  if (process.env[RECOVERY_USERDATA_ENV] === '1') {
    app.setPath('userData', `${defaultUserData}-recovery`)
    return app.requestSingleInstanceLock() ? 'owned' : 'duplicate'
  }

  const record = readRuntimeRecord()
  if (record && record.pid !== process.pid && (await isRecordedInstanceHealthy(record))) {
    // Calling the lock API notifies the primary, which focuses its window.
    app.requestSingleInstanceLock()
    return 'duplicate'
  }

  return app.requestSingleInstanceLock() ? 'owned' : 'stale'
}

async function start() {
  const state = await acquireInstance()

  if (state === 'duplicate') {
    app.quit()
    return
  }

  if (state === 'stale') {
    relaunchIsolated()
    return
  }

  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('will-quit', (event) => {
    clearRuntimeRecord()
    if (!serverHandle) return
    event.preventDefault()
    const { server } = serverHandle
    serverHandle = null
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    server.close(() => app.quit())
  })

  app.whenReady().then(async () => {
    // No application menu (no menu bar, no console surface).
    Menu.setApplicationMenu(null)

    // Start the backend on a random free port; the window origin is the backend URL.
    serverHandle = await createAppServer({ host: '127.0.0.1', port: 0, openBrowser: false })

    const healthy = await waitForBackendHealth(serverHandle.url)
    if (!healthy) {
      dialog.showErrorBox(
        'Nuke File Manager',
        `O backend local não respondeu em ${serverHandle.url}api/health.\n\n` +
          'A aplicação foi encerrada em vez de mostrar uma janela vazia.',
      )
      serverHandle.close().catch(() => {})
      app.quit()
      return
    }

    // Advertise the live backend so the next launch can tell this instance is
    // healthy (and quiet) instead of assuming a stale singleton.
    writeRuntimeRecord({ pid: process.pid, port: serverHandle.port, startedAt: new Date().toISOString() })

    mainWindow = new BrowserWindow({
      width: 1280,
      height: 800,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    })

    mainWindow.loadURL(serverHandle.url)
  })
}

start()
