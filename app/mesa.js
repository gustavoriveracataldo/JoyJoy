// Proceso aparte, solo en Linux, para la ventana de puestos (ver index.js).
// Recibe por su entrada lo que debe mostrar, una línea por cambio, y termina cuando la app la cierra.
import { app, session } from 'electron'
import { createInterface } from 'node:readline'
import { TableWindows } from './table.js'

app.setPath('userData', process.env.JOYJOY_MESA_DATA)
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})

const lines = createInterface({ input: process.stdin })
let last
let windows
lines.on('line', (line) => {
  last = JSON.parse(line)
  windows?.show(last)
})
lines.on('close', () => app.exit(0))

void app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false))
  windows = new TableWindows(process.env.JOYJOY_MESA, () => process.stdout.write('cerrar\n'))
  if (last) windows.show(last)
})
