// La pantalla para cambiar de puesto, encima de todo y en todas las pantallas. No toma el foco: el juego no se entera.
import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'node:path'

const CLOSED = { t: 'table', open: false }

export class TableWindows {
  #url
  #onClose
  #windows = new Map()
  #state = CLOSED

  constructor(server, onClose) {
    this.#url = `${server}/mesa`
    this.#onClose = onClose
    // Se preparan de antemano para que aparezcan al instante.
    this.#layout()
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, this.#layout)
    ipcMain.on('table:ready', this.#ready)
    ipcMain.on('table:close', this.#closed)
  }
  destroy() {
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.off(event, this.#layout)
    ipcMain.off('table:ready', this.#ready)
    ipcMain.off('table:close', this.#closed)
    for (const w of this.#windows.values()) w.destroy()
    this.#windows.clear()
  }
  show(state) {
    this.#state = state
    for (const w of this.#windows.values()) this.#update(w)
  }

  #layout = () => {
    const displays = screen.getAllDisplays()
    for (const [id, w] of this.#windows) {
      if (displays.some((d) => d.id === id)) continue
      w.destroy()
      this.#windows.delete(id)
    }
    for (const { id, bounds } of displays) {
      const known = this.#windows.get(id)
      if (known) known.setBounds(bounds)
      else this.#windows.set(id, this.#open(bounds))
    }
  }
  #open(bounds) {
    const w = new BrowserWindow({
      ...bounds, show: false, frame: false, focusable: false, skipTaskbar: true, resizable: false, movable: false, hasShadow: false,
      thickFrame: false, roundedCorners: false, enableLargerThanScreen: true, backgroundColor: '#12161c', title: 'JoyJoy: cambiar de puesto',
      webPreferences: { preload: join(import.meta.dirname, 'table-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    })
    // Al crearla, Windows la recorta para no tapar la barra de tareas.
    w.setBounds(bounds)
    w.setAlwaysOnTop(true, 'screen-saver')
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (e) => e.preventDefault())
    // Si el servidor no responde, se intenta de nuevo: sin la página, esta ventana no se muestra.
    w.webContents.on('did-fail-load', () => setTimeout(() => w.isDestroyed() || void w.loadURL(this.#url).catch(() => {}), 5000))
    void w.loadURL(this.#url).catch(() => {})
    return w
  }
  #update(w) {
    if (!w.ready) return
    w.webContents.send('table', this.#state)
    if (this.#state.open && !w.isVisible()) {
      w.showInactive()
      // Hay juegos que también se ponen «siempre encima», y se abrieron después que esta ventana.
      w.moveTop()
    }
    if (!this.#state.open && w.isVisible()) w.hide()
  }
  #ready = (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (![...this.#windows.values()].includes(w)) return
    w.ready = true
    this.#update(w)
  }
  #closed = (e) => {
    if ([...this.#windows.values()].includes(BrowserWindow.fromWebContents(e.sender))) this.#onClose()
  }
}
