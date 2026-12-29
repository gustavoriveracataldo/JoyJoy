// Compartir con el motor de Linux; el amigo entra con un enlace desde un navegador, sin cuenta.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { BIN, framesPerSecond, Lab, letIn, lights, login, PAD, sample, tone, until, waitVideo, Watch } from './lib.ts'

const lab = new Lab()
after(() => lab.close())

test('Linux comparte: video, sonido, mandos, vibración, permisos y reconexión', { timeout: 110_000 }, async () => {
  await lab.server()
  const owner = await lab.api('POST', 'register', { username: 'gus', name: 'Gus', password: 'contraseña-larga' })
  const { token } = (await lab.api('POST', 'hosts', { name: 'Bazzite' }, owner.cookie)).body
  if (process.env.EXTERNAL_HOST) writeFileSync(process.env.EXTERNAL_HOST, `${lab.url} ${token}`)
  else lab.spawn(join(BIN, 'joyjoy-host'), ['--managed', '--test-source', '--server', lab.url], { JOYJOY_TOKEN: token, XDG_CONFIG_HOME: lab.dir })

  const gus = await lab.page('gus')
  await login(gus, lab.url, 'gus')
  await gus.getByRole('button', { name: 'Dejar de compartir' }).waitFor() // comparte solo, apenas se conecta
  await gus.getByRole('button', { name: 'Invitar con enlace' }).click()
  const link = await gus.getByLabel('Enlace de invitación').inputValue()
  await gus.getByRole('button', { name: 'Cerrar', exact: true }).click()

  const carlos = await lab.page('carlos')
  await carlos.goto(link)
  await carlos.getByLabel('Tu nombre').fill('Carlos')
  await carlos.getByRole('button', { name: 'Entrar' }).click()
  await carlos.getByText('Esperando que te acepten').waitFor()
  await gus.getByText('Carlos quiere entrar').waitFor()
  if (process.env.SHOTS) await gus.screenshot({ path: join(process.env.SHOTS, 'solicitud.png') })
  const asked = Date.now()
  await letIn(gus, 'Carlos')
  await waitVideo(carlos)
  console.log(`# de aceptar a ver video: ${Date.now() - asked} ms`)

  // Barras de color: blanco, amarillo, cian, verde, magenta, rojo y azul.
  const bars = await sample(carlos, [0, 1, 2, 3, 4, 5, 6].map((i) => [(i + 0.5) / 7, 0.3]))
  const expected = [[255, 255, 255], [255, 255, 0], [0, 255, 255], [0, 255, 0], [255, 0, 255], [255, 0, 0], [0, 0, 255]]
  console.log('# colores:', JSON.stringify(bars))
  bars.forEach((rgb, i) => rgb.forEach((v, c) => assert.ok(Math.abs(v - expected[i]![c]!) <= 22, `barra ${i}: ${rgb}`)))
  const fps = await framesPerSecond(carlos)
  console.log(`# cuadros por segundo: ${fps.toFixed(1)}`)
  assert.ok(fps > 50, `fluidez insuficiente: ${fps}`)
  const { hz, db } = await tone(carlos)
  console.log(`# sonido: ${hz.toFixed(0)} Hz a ${db.toFixed(0)} dB`)
  assert.ok(Math.abs(hz - 440) < 12 && db > -60, `sonido: ${hz} Hz, ${db} dB`)

  // Mando: se enchufa, recibe el número 2 y el kernel ve sus botones.
  const pad = new Watch(lab, `${PAD} 2`)
  await carlos.evaluate(() => (window as any).__plug(0))
  await pad.see('ready 045e:028e')
  await carlos.locator('.menu .seat', { hasText: 'P2' }).waitFor({ state: 'attached' })
  await gus.locator('.couch li:not([data-free]) .seat', { hasText: 'P2' }).waitFor()
  if (process.env.SHOTS) {
    await gus.screenshot({ path: join(process.env.SHOTS, 'jugando.png') })
    await carlos.mouse.move(300, 300)
    await carlos.screenshot({ path: join(process.env.SHOTS, 'visor.png') })
  }
  await carlos.evaluate(() => (window as any).__press(0, 0, 1))
  await pad.see('1 304 1') // BTN_SOUTH presionado
  await lights(gus, 'Carlos', 'Mando', true)
  await lights(gus, 'Carlos', 'Teclado', false)
  await carlos.evaluate(() => { (window as any).__press(0, 0, 0); (window as any).__press(0, 7, 1); (window as any).__press(0, 14, 1); (window as any).__pads[0].axes = [-1, 0, 0, 1] })
  await pad.see('1 304 0')
  await pad.see('3 5 255') // gatillo derecho a fondo
  await pad.see('3 16 -1') // cruceta a la izquierda
  await pad.see('3 0 -32767')
  await pad.see('3 4 32767')
  pad.command('rumble')
  await until(() => carlos.evaluate(() => (window as any).__rumbles.length > 0), 'vibración en el mando del amigo')
  const rumble = await carlos.evaluate(() => (window as any).__rumbles[0])
  assert.ok(Math.abs(rumble.strongMagnitude - 0.75) < 0.01 && Math.abs(rumble.weakMagnitude - 0.25) < 0.01 && rumble.duration === 300, JSON.stringify(rumble))

  // Quitar el permiso desenchufa el mando al instante; devolverlo recupera el mismo número.
  const permission = gus.getByRole('group', { name: 'Permisos de Carlos' }).getByRole('switch', { name: 'Mando' })
  await lights(gus, 'Carlos', 'Mando', true)
  await permission.click()
  await pad.see('gone')
  await lights(gus, 'Carlos', 'Mando', false)
  await gus.locator('.couch li:not([data-free]) .seat', { hasText: 'P2' }).waitFor({ state: 'detached' })
  await permission.click()
  await gus.locator('.couch li:not([data-free]) .seat', { hasText: 'P2' }).waitFor()

  // Se cae y vuelve: entra sin pedir permiso y conserva su número.
  await carlos.reload()
  await waitVideo(carlos)
  await carlos.evaluate(() => (window as any).__plug(0))
  await gus.locator('.couch li:not([data-free]) .seat', { hasText: 'P2' }).waitFor()

  await gus.getByRole('button', { name: 'Sacar' }).click()
  await carlos.getByText('Te desconectaron de la sesión.').waitFor()
  await gus.getByRole('button', { name: 'Dejar de compartir' }).click()
  await gus.getByRole('button', { name: 'Compartir pantalla' }).waitFor()
})
