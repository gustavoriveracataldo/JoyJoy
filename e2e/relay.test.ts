// Dos redes que no permiten conexión directa: todo el video pasa por el servidor TURN.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { BIN, framesPerSecond, Lab, login, waitVideo } from './lib.ts'

const lab = new Lab()
after(() => lab.close())

test('funciona retransmitido por TURN', { skip: !process.env.TURN_URLS && 'requiere TURN_URLS', timeout: 70_000 }, async () => {
  await lab.server()
  const { cookie } = await lab.api('POST', 'register', { username: 'gus', name: 'Gus', password: 'contraseña-larga' })
  const { token } = (await lab.api('POST', 'hosts', { name: 'PC' }, cookie)).body
  lab.spawn(join(BIN, 'joyjoy-host'), ['--managed', '--test-source', '--server', lab.url], { JOYJOY_TOKEN: token, XDG_CONFIG_HOME: lab.dir })
  // Quien mira tiene prohibida cualquier ruta que no sea la retransmitida.
  const page = await lab.page('gus', (p) => p.addInitScript(() => {
    const Real = RTCPeerConnection
    ;(window as any).RTCPeerConnection = class extends Real {
      constructor(c: RTCConfiguration) { super({ ...c, iceTransportPolicy: 'relay' }) }
    }
  }))
  await login(page, lab.url, 'gus')
  await page.getByRole('button', { name: 'Compartir pantalla' }).click()
  await page.getByRole('button', { name: 'Conectarme' }).click()
  await waitVideo(page)
  await page.getByText('retransmitido').waitFor({ state: 'attached' })
  const fps = await framesPerSecond(page)
  console.log(`# cuadros por segundo: ${fps.toFixed(1)}`)
  assert.ok(fps > 50)
})
