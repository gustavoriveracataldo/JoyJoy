// Formatos de video: quien puede recibir el elegido lo recibe, y a la vez a los demás les llega H.264.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { Page } from 'playwright-core'
import { connect, framesPerSecond, Lab, letIn, login, sample, until, waitVideo } from './lib.ts'

// Sin tarjeta de video en la prueba: AV1 se codifica en el procesador, que la app nunca elige por su cuenta.
process.env.JOYJOY_ENCODERS ??= 'libx264,libopenh264,libaom-av1'
const lab = new Lab()
after(() => lab.close())
const engine = process.env.ENGINE === 'web' ? 'web' : 'native'

const using = async (page: Page, codec: string) => {
  await until(async () => (await page.locator('.stats').textContent({ timeout: 500 }).catch(() => ''))?.includes(codec), `video en ${codec}`)
  if (engine === 'web') return // la pantalla virtual no tiene colores conocidos
  const [yellow, red] = await sample(page, [[1.5 / 7, 0.3], [5.5 / 7, 0.3]])
  const close = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]!) <= 22)
  assert.ok(close(yellow!, [255, 255, 0]) && close(red!, [255, 0, 0]), `colores en ${codec}: ${yellow} ${red}`)
  console.log(`# ${codec}: ${(await framesPerSecond(page, 1500)).toFixed(0)} cuadros por segundo`)
}

test('dos amigos con formatos distintos al mismo tiempo', { timeout: 60_000 }, async () => {
  await lab.server()
  const owner = await lab.api('POST', 'register', { username: 'gus', name: 'Gus', password: 'contraseña-larga' })
  for (const username of ['nuevo', 'viejo', 'roto']) {
    const { cookie } = await lab.api('POST', 'register', { username, name: username, password: 'contraseña-larga' })
    await lab.api('POST', 'friends', { username }, owner.cookie)
    await lab.api('POST', 'friends', { username: 'gus' }, cookie)
  }
  const gus = await lab.app('gus', engine)
  const old = await lab.page('viejo', (p) => p.addInitScript(() => {
    const real = RTCRtpReceiver.getCapabilities.bind(RTCRtpReceiver)
    RTCRtpReceiver.getCapabilities = (kind) => ({ ...real(kind)!, codecs: real(kind)!.codecs.filter((c) => c.mimeType !== 'video/AV1') })
    // Con Chromium la elección se hace al negociar: un navegador sin AV1 no lo reconoce en la oferta.
    const set = RTCPeerConnection.prototype.setRemoteDescription
    RTCPeerConnection.prototype.setRemoteDescription = function (this: RTCPeerConnection, d: any) {
      return (set as any).call(this, { ...d, sdp: d.sdp.replace(/AV1\/90000/g, 'NADA/90000') })
    } as typeof set
  }))
  const modern = await lab.page('nuevo')
  // Dice que puede con AV1, pero nunca llega a mostrar nada: tiene que pasarse solo a H.264.
  const broken = await lab.page('roto', (p) => p.addInitScript(() => {
    const real = RTCPeerConnection.prototype.getStats
    RTCPeerConnection.prototype.getStats = async function (this: RTCPeerConnection) {
      const all = new Map([...(await real.call(this)).entries()].map(([k, v]) => [k, { ...v }]))
      for (const s of all.values()) if (s.type === 'inbound-rtp' && all.get(s.codecId)?.mimeType === 'video/AV1') s.framesDecoded = 0
      return all as any
    }
  }))
  await Promise.all([login(broken, lab.url, 'roto'), login(gus, lab.url, 'gus'), login(old, lab.url, 'viejo'), login(modern, lab.url, 'nuevo')])

  await gus.getByText('Este PC', { exact: true }).waitFor()
  const { state } = await (await fetch(`${lab.url}/api/state`, { headers: { cookie: owner.cookie } })).json() as any
  const av1 = gus.getByLabel('Formato de video').locator('option[value=av1]')
  await gus.getByRole('button', { name: 'Ajustes' }).click()
  if (engine === 'native') await gus.getByLabel('Formato de video').selectOption('av1')
  else {
    // Sin tarjeta que codifique AV1 la app no deja elegirlo; aquí se fuerza para probar la negociación.
    assert.ok(await av1.isDisabled())
    await lab.api('PATCH', `hosts/${state.hosts[0].id}`, { settings: { codec: 'av1' } }, owner.cookie)
    await gus.getByRole('button', { name: 'Cerrar', exact: true }).click()
    await gus.getByRole('button', { name: 'Ajustes' }).click()
  }
  // De paso, la combinación: se toca en el dibujo, y con un solo botón no deja guardar.
  await gus.getByRole('tab', { name: 'Mandos' }).click()
  const combo = gus.getByRole('group', { name: 'Combinación de botones' })
  for (const name of ['Superior izquierdo', 'Superior derecho']) await combo.getByRole('button', { name, exact: true }).click()
  assert.ok(await gus.getByRole('button', { name: 'Guardar' }).isDisabled())
  // También se graba con un mando, pero solo si se pide: jugar con los ajustes abiertos no la cambia.
  const chosen = () => combo.getByRole('button', { pressed: true }).evaluateAll((all) => all.map((b) => b.getAttribute('aria-label')))
  const sticks = (value: number) => gus.evaluate((v) => { for (const b of [10, 11]) (window as any).__press(0, b, v) }, value)
  await gus.evaluate(() => (window as any).__plug(0))
  await sticks(1)
  await combo.locator('[data-held]').nth(1).waitFor()
  await sticks(0)
  await combo.locator('[data-held]').first().waitFor({ state: 'detached' })
  assert.deepEqual(await chosen(), ['Central izquierdo'])
  await gus.getByRole('button', { name: 'Elegir con el mando' }).click()
  await sticks(1)
  await gus.locator('.combo [data-held]').nth(1).waitFor()
  await sticks(0)
  await gus.getByText('Clic del stick izquierdo + Clic del stick derecho').waitFor()
  assert.deepEqual(await chosen(), ['Clic del stick izquierdo', 'Clic del stick derecho'])
  // Si falta algo en otra pestaña, al guardar se muestra esa.
  const nameField = gus.getByLabel('Nombre')
  await gus.getByRole('tab', { name: 'Este PC' }).click()
  const pcName = await nameField.inputValue()
  await nameField.fill('')
  await gus.getByRole('tab', { name: 'Video' }).click()
  await gus.getByRole('button', { name: 'Guardar' }).click()
  await nameField.waitFor()
  await nameField.fill(pcName)
  await gus.getByRole('button', { name: 'Guardar' }).click()
  await gus.getByRole('dialog').waitFor({ state: 'detached' })

  // Medir la subida (contra un servidor simulado) y usar lo que recomienda.
  await gus.route('https://speed.cloudflare.com/**', (r) => setTimeout(() => void r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' } }).catch(() => {}), 400))
  await gus.getByRole('button', { name: 'Ajustes' }).click()
  await gus.getByRole('button', { name: 'Medir mi internet' }).click()
  await gus.getByRole('button', { name: 'Usar estas opciones' }).click()
  await gus.getByText('Ya está elegido').waitFor()
  const field = (label: string) => gus.getByLabel(label).inputValue()
  const picked = { maxHeight: Number(await field('Resolución')), fps: Number(await field('Fluidez')), maxKbps: Number(await field('Velocidad máxima (Mbps)')) * 1000 }
  const advice = await gus.getByRole('region', { name: 'Rendimiento' }).textContent()
  console.log(`# medición simulada: ${advice}`)
  assert.ok(advice!.includes(`${picked.fps} FPS · ${picked.maxKbps / 1000} Mbps`))
  // El resto de la prueba sigue con AV1.
  if (engine === 'native') await gus.getByLabel('Formato de video').selectOption('av1')
  await gus.getByRole('button', { name: 'Guardar' }).click()
  await gus.getByRole('dialog').waitFor({ state: 'detached' })
  const saved = ((await (await fetch(`${lab.url}/api/state`, { headers: { cookie: owner.cookie } })).json()) as any).state.hosts[0].settings
  assert.deepEqual({ ...saved, ...picked }, saved)
  if (engine === 'web') await lab.api('PATCH', `hosts/${state.hosts[0].id}`, { settings: { codec: 'av1' } }, owner.cookie)

  await gus.getByRole('button', { name: 'Compartir pantalla' }).click()
  for (const [page, name] of [[broken, 'roto'], [modern, 'nuevo'], [old, 'viejo']] as const) {
    await connect(page)
      await letIn(gus, name)
    await waitVideo(page)
  }
  await Promise.all([using(modern, 'AV1'), using(old, 'H.264'), until(() => broken.locator('.stats').textContent().then((t) => t!.includes('H.264')), 'que se pase a H.264')])
  if (engine === 'native') await gus.getByText('H.264 con CPU y AV1 con CPU').waitFor()
})
