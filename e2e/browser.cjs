// Un navegador corriente para las pruebas: cada ventana tiene su propia sesión y no recibe nada de la app.
const { app, BrowserWindow } = require('electron')
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.on('window-all-closed', () => {})
globalThis.openWindow = (name) => {
  const w = new BrowserWindow({ width: 1200, height: 800, webPreferences: { partition: name, backgroundThrottling: false } })
  return w.loadURL('about:blank')
}
