// App de escritorio: la misma en Linux y Windows. Muestra la interfaz que sirve el servidor
// y le presta lo que un navegador no puede hacer: compartir este PC y aplicar los mandos.
import { app, BrowserWindow, desktopCapturer, ipcMain, Menu, net, Notification, powerSaveBlocker, safeStorage, screen, session, shell, Tray } from 'electron'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { appIcon } from './icons.js'
import { allowPads } from './pads.js'
import { TableWindows } from './table.js'

const PLATFORM = process.platform === 'win32' ? 'windows' : 'linux'
const here = import.meta.dirname
const binDir = app.isPackaged ? join(process.resourcesPath, 'bin') : join(here, 'bin', PLATFORM === 'windows' ? 'win' : 'linux')
const bin = (name) => join(binDir, PLATFORM === 'windows' ? `${name}.exe` : name)

if (process.env.JOYJOY_PROFILE) app.setPath('userData', process.env.JOYJOY_PROFILE)
if (!app.requestSingleInstanceLock()) app.exit(0)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
if (PLATFORM === 'linux') app.commandLine.appendSwitch('enable-features', 'PulseaudioLoopbackForScreenShare')

/** En Linux se prefiere el motor propio. Si le faltan librerías en esta distribución, captura Chromium. */
const engine = process.env.JOYJOY_ENGINE
  ?? (PLATFORM === 'linux' && spawnSync(bin('joyjoy-host'), ['--check'], { timeout: 5000 }).status === 0 ? 'native' : 'web')

// ---------------------------------------------------------------- configuración
const configFile = join(app.getPath('userData'), 'joyjoy.json')
let config = { server: '', devices: {}, muted: [] }
try {
  config = { ...config, ...JSON.parse(readFileSync(configFile, 'utf8')) }
} catch { /* primera vez */ }
// El servidor de siempre, para que nadie tenga que escribir la dirección. Una de prueba (túnel o este mismo PC) no se conserva.
const { url: home } = JSON.parse(readFileSync(join(here, 'server.json'), 'utf8'))
if (home && (!config.server || /\.trycloudflare\.com$|^http:\/\/localhost/.test(config.server))) config.server = home
const save = () => writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 })

const seal = (text) => safeStorage.isEncryptionAvailable() ? { enc: safeStorage.encryptString(text).toString('base64') } : { raw: text }
const unseal = (box) => {
  try {
    return box.enc ? safeStorage.decryptString(Buffer.from(box.enc, 'base64')) : box.raw
  } catch {
    return null
  }
}

/** Solo se acepta HTTPS, salvo hacia este mismo equipo. */
function parseServer(text) {
  try {
    const url = new URL(/^https?:\/\//.test(text.trim()) ? text.trim() : `https://${text.trim()}`)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    return url.protocol === 'https:' || local ? url.origin : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- ventana
let win
let tray
let sharing = false
let quitting = false
let blocker
let awake
let told = false
let retry
/** Se abrió sola al encender el PC: queda en la bandeja. */
const quiet = process.argv.includes('--oculto')

function createWindow(visible = true) {
  win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 420, minHeight: 480, show: visible, backgroundColor: '#030512', autoHideMenuBar: true, icon: join(here, 'icon.png'),
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  })
  win.setMenuBarVisibility(false)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin !== config.server) e.preventDefault()
  })
  win.webContents.on('did-fail-load', (_e, code, _d, _u, isMain) => isMain && code !== -3 && unreachable())
  win.webContents.on('did-navigate', (_e, url, status) => {
    if (url.startsWith('file:')) return
    clearInterval(retry)
    // Contestó, pero con una página de error: por ejemplo, de Cloudflare.
    if (status >= 400) unreachable()
  })
  // Mientras se comparte, cerrar la ventana solo la esconde: la partida continúa.
  win.on('close', (e) => {
    if (sharing && !quitting) {
      e.preventDefault()
      win.hide()
      if (!told) new Notification({ title: 'JoyJoy sigue compartiendo tu pantalla', body: 'Para cerrarlo del todo, usa Salir en su icono de la bandeja.' }).show()
      told = true
    }
  })
  win.on('closed', () => {
    win = undefined
    clearInterval(retry)
    table.stop()
  })
  if (config.server) void win.loadURL(config.server).catch(() => {})
  else void showSetup()
}
/** Sigue intentando: al encender el PC, la app puede abrirse antes de que haya internet. */
function unreachable() {
  void showSetup('No se pudo contactar a ese servidor. Se sigue intentando.')
  clearInterval(retry)
  retry = setInterval(async () => {
    const ok = await net.fetch(`${config.server}/api/state`).then((r) => r.ok, () => false)
    if (ok && win?.webContents.getURL().startsWith('file:')) void win.loadURL(config.server).catch(() => {})
  }, 5000)
}
const showSetup = (error = '') => win?.loadFile(join(here, 'setup.html'), { query: { server: config.server, error } })
function showWindow() {
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

app.on('second-instance', showWindow)
app.on('activate', showWindow)
app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => {
  quitting = true
  stopAll()
})

// ---------------------------------------------------------------- programas nativos
/** Mantiene vivo un programa auxiliar y lo reinicia si se cae. */
function helper(file, { restart, onStart, onLine, onData }) {
  let child
  let wanted = null
  let timer
  const start = () => {
    if (!existsSync(file)) return console.error(`falta ${file}`)
    child = spawn(file, wanted.args, { env: { ...process.env, ...wanted.env }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
    const me = child
    child.stdin.on('error', () => {})
    if (onData) child.stdout.on('data', onData)
    else {
      let rest = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()
        for (const line of lines) if (line) onLine?.(line)
      })
    }
    child.on('error', (e) => console.error(`${file}:`, e.message))
    child.on('exit', (code) => {
      if (child !== me) return
      child = undefined
      // El código 2 significa que no sirve de nada insistir (por ejemplo, el PC fue desvinculado).
      if (wanted && restart && code !== 2) timer = setTimeout(start, 3000)
    })
    onStart?.()
  }
  return {
    get active() { return !!wanted },
    start(args = [], env = {}) {
      this.stop()
      wanted = { args, env }
      start()
    },
    stop() {
      wanted = null
      clearTimeout(timer)
      child?.stdin.end()
      child = undefined
    },
    write(line) {
      child?.stdin.write(`${line}\n`)
    },
  }
}
/** Apps que tus amigos no oyen. Va por la entrada de quien mezcla el sonido, al iniciar y con cada cambio. */
const sendMuted = (to) => to.write(JSON.stringify({ muted: config.muted.map((a) => a.key) }))
/** Un mensaje de los programas nativos que es para la app y no para la interfaz. */
const parse = (line) => {
  try {
    return JSON.parse(line)
  } catch (e) {
    console.error('programa nativo:', e.message)
  }
}
const native = helper(bin('joyjoy-host'), {
  restart: true,
  onStart: () => sendMuted(native),
  onLine: (line) => {
    const m = parse(line)
    if (m?.t === 'table') table.show(m)
  },
})
// Cuando la pantalla la captura Chromium, el sonido sin las apps silenciadas lo mezcla este programa.
const mixer = PLATFORM === 'windows' ? 'joyjoy-input' : 'joyjoy-host'
let odd = Buffer.alloc(0)
const mix = helper(bin(mixer), {
  restart: true,
  onStart: () => {
    odd = Buffer.alloc(0)
    sendMuted(mix)
  },
  // Cada cuadro son 8 bytes, y la tubería puede cortarlos en cualquier parte.
  onData: (chunk) => {
    const data = Buffer.concat([odd, chunk])
    const whole = data.length - (data.length % 8)
    odd = data.subarray(whole)
    if (whole) win?.webContents.send('mix', data.subarray(0, whole))
  },
})
const input = helper(bin('joyjoy-input'), {
  restart: true,
  onLine: (line) => {
    const m = parse(line)
    if (m?.t === 'table') table.show(m)
    else if (m) win?.webContents.send('input', m)
  },
})

/** Pantalla para cambiar de puesto. Está lista mientras se comparte, para que aparezca al instante sobre el juego. */
const closeTable = () => {
  if (native.active) native.write(JSON.stringify({ table: false }))
  if (input.active) input.write(JSON.stringify({ t: 'table', open: false }))
}
const mesa = helper(process.execPath, { restart: false, onLine: (line) => line === 'cerrar' && closeTable() })
const table = {
  windows: undefined,
  start() {
    if (this.windows || mesa.active) return
    if (PLATFORM === 'windows') this.windows = new TableWindows(config.server, closeTable)
    else {
      const own = app.isPackaged ? [] : [here]
      const flags = process.argv.filter((a) => a === '--no-sandbox')
      mesa.start([...own, '--mesa', '--ozone-platform=x11', ...flags], { JOYJOY_MESA: config.server, JOYJOY_MESA_DATA: join(app.getPath('userData'), 'mesa') })
    }
  },
  stop() {
    this.windows?.destroy()
    this.windows = undefined
    mesa.stop()
  },
  show(state) {
    this.windows?.show(state)
    if (mesa.active) mesa.write(JSON.stringify(state))
  },
}

function stopAll() {
  native.stop()
  input.stop()
  mix.stop()
  table.stop()
}

// ---------------------------------------------------------------- puente con la interfaz
/** Solo atiende a la página del servidor configurado, en el marco principal. */
function trusted(e) {
  const frame = e.senderFrame
  return !!frame && frame === win?.webContents.mainFrame && new URL(frame.url).origin === config.server
}
const handle = (channel, f) => ipcMain.handle(channel, (e, ...args) => {
  if (!trusted(e)) throw new Error('origen no permitido')
  return f(...args)
})
const listen = (channel, f) => ipcMain.on(channel, (e, ...args) => trusted(e) && f(...args))
const deviceKey = (userId) => `${config.server} ${userId}`

handle('device:get', (userId) => {
  const saved = config.devices[deviceKey(userId)]
  const token = saved && unseal(saved.token)
  return token ? { id: saved.id, token } : null
})
handle('device:set', (userId, device) => {
  if (device) config.devices[deviceKey(userId)] = { id: String(device.id), token: seal(String(device.token)) }
  else delete config.devices[deviceKey(userId)]
  save()
})
handle('native:start', (token) => {
  const extra = process.env.JOYJOY_TEST_SOURCE ? [`--test-${process.env.JOYJOY_TEST_SOURCE}`] : []
  native.start(['--managed', '--server', config.server, ...extra], { JOYJOY_TOKEN: String(token) })
})
handle('native:stop', stopAll)
handle('pads:allow', allowPads)
/** Pistas para encontrar el icono de cada app. Se quedan aquí: la página solo pide iconos por nombre. */
const iconHints = new Map()
handle('audio:get', async () => {
  const [apps, problem] = await new Promise((done) => {
    execFile(bin(mixer), ['--audio-apps'], { timeout: 5000, windowsHide: true }, (error, out, err) => {
      try {
        done([JSON.parse(out)])
      } catch {
        const missing = err.includes('shared libraries') || error?.code === 'ENOENT'
        done([[], missing ? 'En este PC la app no puede separar el sonido por app.' : err.trim().replace(/^Error: /, '') || 'No se pudo consultar el sonido.'])
      }
    })
  })
  for (const { key, icon } of apps) iconHints.set(key, icon)
  return { apps: apps.map(({ icon, ...a }) => a), problem }
})
handle('audio:icon', ({ key, name }) => appIcon({ key: String(key), name: String(name) }, iconHints.get(key)))
handle('audio:set', (apps) => {
  config.muted = apps.slice(0, 200).map((a) => ({ key: String(a.key).slice(0, 200), name: String(a.name).slice(0, 200) }))
  save()
  sendMuted(native)
  sendMuted(mix)
})
handle('mix:start', () => mix.start(['--audio']))
handle('mix:stop', () => mix.stop())
handle('screens', async () => {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 480, height: 300 } })
  return sources.map((s, i) => {
    const size = screen.getAllDisplays().find((d) => String(d.id) === s.display_id)?.size
    return { id: s.id, name: `Pantalla ${i + 1}${size ? ` (${size.width}×${size.height})` : ''}`, thumb: s.thumbnail.toDataURL() }
  })
})
let chosen = null
handle('capture', async (sourceId) => {
  chosen = sourceId
  await win.webContents.executeJavaScript('window.__joyjoyCapture()', true)
})
listen('input', (message) => {
  if (!input.active) input.start()
  input.write(JSON.stringify(message))
})
/** Mientras se comparte, el PC no se suspende. La pantalla puede apagarse si no hay nadie conectado. */
function stayAwake(wanted) {
  if (wanted === awake) return
  if (awake) powerSaveBlocker.stop(blocker)
  if (wanted) blocker = powerSaveBlocker.start(wanted)
  awake = wanted
}
listen('sharing', (on, busy = true) => {
  sharing = !!on
  if (sharing) table.start()
  else table.stop()
  stayAwake(sharing ? (busy ? 'prevent-display-sleep' : 'prevent-app-suspension') : undefined)
  tray?.setToolTip(sharing ? 'JoyJoy: compartiendo tu pantalla' : 'JoyJoy')
})
listen('notify', (title, body) => {
  const n = new Notification({ title: String(title).slice(0, 100), body: String(body).slice(0, 200), urgency: 'critical' })
  n.on('click', showWindow)
  n.show()
  win?.flashFrame(true)
})
/** Abrirse al encender el PC. Solo para la app instalada: desde el código fuente no hay un programa fijo que abrir. */
const program = PLATFORM === 'windows' ? process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath : process.env.APPIMAGE
const autostart = app.isPackaged && program && (PLATFORM === 'windows'
  ? {
      get: () => app.getLoginItemSettings({ path: program, args: ['--oculto'] }).openAtLogin,
      set: (on) => app.setLoginItemSettings({ openAtLogin: on, path: program, args: ['--oculto'] }),
    }
  : {
      file: join(app.getPath('appData'), 'autostart', 'joyjoy.desktop'),
      get() { return existsSync(this.file) },
      set(on) {
        if (!on) return rmSync(this.file, { force: true })
        mkdirSync(join(this.file, '..'), { recursive: true })
        writeFileSync(this.file, `[Desktop Entry]\nType=Application\nName=JoyJoy\nExec="${program.replace(/["`$\\]/g, '\\$&')}" --oculto\n`)
      },
    })
handle('autostart', (on) => autostart && autostart.set(on === true))

listen('server:change', () => {
  stopAll()
  void showSetup()
})
// La página de configuración es local: solo ella puede elegir el servidor.
ipcMain.handle('server:set', (e, text) => {
  if (!e.senderFrame?.url.startsWith('file:')) throw new Error('origen no permitido')
  const server = parseServer(String(text))
  if (!server) return 'Escribe una dirección que empiece con https://'
  config.server = server
  save()
  void win.loadURL(server).catch(() => {})
  return ''
})
ipcMain.on('info', (e) => { e.returnValue = { platform: PLATFORM, muted: config.muted, hostname: hostname().split('.')[0], engine, autoShare: process.env.JOYJOY_AUTOSHARE !== 'no', autostart: autostart ? autostart.get() : undefined } })

// ---------------------------------------------------------------- arranque
const allowed = new Set(['media', 'display-capture', 'fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write'])
const fromServer = (url) => {
  try {
    return new URL(url).origin === config.server
  } catch {
    return false
  }
}

function ready() {
  session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(allowed.has(permission) && fromServer(wc.getURL())))
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission) && fromServer(origin))
  session.defaultSession.setDisplayMediaRequestHandler(async (request, done) => {
    const sources = await desktopCapturer.getSources({ types: ['screen'] })
    const video = sources.find((s) => s.id === chosen) ?? sources[0]
    if (!video || !fromServer(request.securityOrigin)) return done({})
    // `loopback` es el sonido del sistema, no el micrófono.
    done(request.audioRequested ? { video, audio: 'loopback' } : { video })
  })

  if (process.env.JOYJOY_SERVER) config.server = parseServer(process.env.JOYJOY_SERVER) ?? config.server
  tray = new Tray(join(here, 'tray.png'))
  tray.setToolTip('JoyJoy')
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Abrir JoyJoy', click: showWindow }, { type: 'separator' }, { label: 'Salir', click: () => app.quit() }]))
  tray.on('click', showWindow)
  createWindow(!quiet || !config.server)
}
// Sin `await`: Electron no avisa que está listo hasta que este módulo termina de cargarse.
void app.whenReady().then(ready)
