// Pasarse los controles: el mando de quien comparte y el de un amigo se cambian de puesto sin que el juego lo note.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { connect, Lab, letIn, login, PAD, screenshot, until, waitVideo, Watch, WINDOWS } from './lib.ts'

const lab = new Lab()
after(() => lab.close())
const engine = WINDOWS || process.env.ENGINE === 'web' ? 'web' : 'native'
const shot = async (name: string, from = lab) => {
  const { png, corners } = await screenshot(from)
  if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, `${name}.png`), png)
  return corners
}

/** Si las cuatro esquinas tienen ese color. Windows los redondea un poco al capturar la pantalla. */
const filled = (corners: number[][], color: number[]) => corners.every((c) => c.every((v, i) => Math.abs(v - color[i]!) <= 4))
const TABLE = [18, 22, 28]
const GAME = [192, 48, 32]

test('dos personas se cambian los controles con una combinación de botones', { timeout: 70_000, skip: WINDOWS }, async () => {
  // El motor solo toma este mando: los que haya enchufados de verdad no se tocan.
  // Con cada motor se prueba un tipo de mando; en el 8BitDo por Bluetooth los botones llevan otros códigos.
  const kind = engine === 'web' ? '8bitdo' : 'xbox'
  const own = lab.fakePad((process.env.JOYJOY_LOCAL_PADS = `Mando de ${PAD}`), kind)
  const combo = kind === '8bitdo' ? [308, 309, 310] : [310, 311, 314]
  await lab.server()
  const a = await lab.api('POST', 'register', { username: 'gus', name: 'Gus', password: 'contraseña-larga' })
  const b = await lab.api('POST', 'register', { username: 'derek', name: 'Derek', password: 'contraseña-larga' })
  await lab.api('POST', 'friends', { username: 'derek' }, a.cookie)
  await lab.api('POST', 'friends', { username: 'gus' }, b.cookie)
  const [gus, derek] = [await lab.app('gus', engine), await lab.page('derek')]
  await Promise.all([login(gus, lab.url, 'gus'), login(derek, lab.url, 'derek')])

  const [p1, p2] = [1, 2].map((n) => new Watch(lab, `${PAD} ${n}`)) as [Watch, Watch]
  await gus.getByRole('button', { name: 'Compartir pantalla' }).click()
  await p1.see('ready 045e:028e')
  await gus.getByText('abre el juego después de compartir').waitFor()
  await connect(derek)
  await letIn(gus, 'Derek')
  await waitVideo(derek)
  await derek.evaluate(() => (window as any).__plug(0))
  await p2.see('ready 045e:028e')

  // Antes de cambiar, cada uno maneja el suyo.
  const press = (button: number, value: number) => derek.evaluate(([b, v]) => (window as any).__press(0, b, v), [button, value] as const)
  const tap = async (button: number) => {
    await press(button, 1)
    await derek.waitForTimeout(60)
    await press(button, 0)
    await derek.waitForTimeout(60)
  }
  own.command('1 304 1')
  await p1.see('1 304 1')
  own.command('1 304 0')
  own.command('3 5 1023')
  await p1.see('3 5 255') // gatillo, de 10 a 8 bits
  own.command('3 5 0')
  const before = await shot('mesa-antes')

  // Derek mantiene LB + RB + Select: se tapa el juego en las dos pantallas y el mando virtual queda en reposo.
  for (const button of [4, 5, 8]) await press(button, 1)
  const table = derek.getByRole('dialog', { name: 'Cambiar de puesto' })
  await table.waitFor()
  await p2.see('1 310 0')
  for (const button of [4, 5, 8]) await press(button, 0)
  await table.getByText('Derek pidió cambiar de puesto').waitFor()
  await table.getByText('Gus', { exact: true }).waitFor()
  await until(async () => (await shot('mesa-host')).join() !== before.join(), 'la pantalla de puestos sobre el juego')
  assert.ok(filled(await shot('mesa-host'), TABLE), 'tapa hasta las esquinas')

  // Derek va al puesto 1 y confirma. Nada de eso llega al juego.
  const [seen1, seen2] = [p1.lines.length, p2.lines.length]
  await tap(14)
  await table.locator('.player[data-seat="1"]', { hasText: 'Derek' }).waitFor()
  if (process.env.SHOTS) await derek.screenshot({ path: join(process.env.SHOTS, 'mesa-amigo.png') })
  own.command('3 16 1')
  own.command('3 16 0')
  await table.locator('.player[data-seat="2"]', { hasText: 'Gus' }).waitFor()
  assert.equal(await table.getByText('Tú', { exact: true }).count(), 0, 'todos se ven por su nombre')
  await tap(0)
  await table.getByText('Falta Gus', { exact: true }).waitFor()
  own.command('1 304 1')
  await table.getByText('Listo, a jugar').waitFor()
  own.command('1 304 0')
  if (process.env.SHOTS) await derek.screenshot({ path: join(process.env.SHOTS, 'mesa-lista.png') })
  await table.waitFor({ state: 'detached' })
  assert.deepEqual([p1.lines.length, p2.lines.length], [seen1, seen2], `llegó al juego: ${p1.lines.slice(seen1)} | ${p2.lines.slice(seen2)}`)
  await until(async () => (await shot('mesa-despues')).join() === before.join(), 'que se vuelva a ver el juego')

  // Ahora Derek es el jugador 1 y Gus el 2, sin que ningún mando se haya desenchufado.
  await press(2, 1)
  await p1.see('1 307 1')
  await press(2, 0)
  own.command('1 305 1')
  await p2.see('1 305 1')
  own.command('1 305 0')
  assert.ok(![...p1.lines, ...p2.lines].includes('gone'))
  await gus.locator('.couch li', { hasText: 'Gus' }).locator('.seat', { hasText: 'P2' }).waitFor()
  await gus.locator('.couch li', { hasText: 'Derek' }).locator('.seat', { hasText: 'P1' }).waitFor()
  await derek.locator('.menu .seat', { hasText: 'P1' }).waitFor({ state: 'attached' })
  if (process.env.SHOTS) {
    const to = (name: string) => ({ path: join(process.env.SHOTS!, `${name}.png`) })
    await derek.screenshot(to('visor'))
    await derek.getByRole('button', { name: 'Menú de JoyJoy' }).click()
    await derek.screenshot(to('visor-menu'))
    await derek.keyboard.press('Escape')
    await gus.screenshot(to('jugando'))
    await gus.getByRole('button', { name: 'Ajustes' }).click()
    await gus.getByRole('tab', { name: 'Mandos' }).click()
    await gus.screenshot(to('ajustes'))
    await gus.getByRole('button', { name: 'Cerrar', exact: true }).click()
  }
  // La vibración también cambia de manos.
  p1.command('rumble')
  await until(() => derek.evaluate(() => (window as any).__rumbles.some((r: any) => r.duration === 300)), 'vibración del jugador 1 en el mando de Derek')
  p2.command('rumble')
  await own.see('rumble 49152 16384')

  // Desde la app también se abre. Si los dos confirman el mismo puesto, lo manejan entre los dos.
  await gus.getByRole('button', { name: 'Cambiar puestos' }).click()
  await table.waitFor()
  own.command('3 16 -1')
  own.command('3 16 0')
  own.command('1 304 1')
  own.command('1 304 0')
  await table.getByText('Falta Derek. Si Derek confirma en P1, lo comparten').waitFor()
  if (process.env.SHOTS) await derek.screenshot({ path: join(process.env.SHOTS, 'mesa-compartir.png') })
  await tap(0)
  await table.getByText('Gus y Derek manejan P1 entre los dos').waitFor()
  if (process.env.SHOTS) await derek.screenshot({ path: join(process.env.SHOTS, 'mesa-compartida.png') })
  for (const who of ['Gus', 'Derek']) await gus.locator('.couch li', { hasText: who }).locator('.seat', { hasText: 'P1' }).waitFor()
  await table.waitFor({ state: 'detached' })
  const [both, alone] = [p1.lines.length, p2.lines.length]
  own.command('1 305 1')
  await until(() => p1.lines.slice(both).includes('1 305 1'), 'el botón de Gus en P1')
  await tap(2)
  await until(() => p1.lines.slice(both).includes('1 307 0'), 'el botón de Derek en P1')
  own.command('1 305 0')
  await until(() => p1.lines.slice(both).includes('1 305 0'), 'que Gus suelte')
  const heard = p1.lines.slice(both).filter((l) => l.startsWith('1 '))
  assert.deepEqual(heard, ['1 305 1', '1 307 1', '1 307 0', '1 305 0'], 'ninguno suelta los botones del otro')
  assert.deepEqual(p2.lines.slice(alone), [], 'P2 queda enchufado y quieto')

  // Y con la combinación en ese mando, que también la cierra.
  for (const state of ['visible', 'detached'] as const) {
    for (const key of combo) own.command(`1 ${key} 1`)
    await table.waitFor({ state })
    for (const key of combo) own.command(`1 ${key} 0`)
    await derek.waitForTimeout(200)
  }

  // Gus pasa a P2 y sacan a Derek, que tenía P1: el puesto sigue ahí y Gus puede volver, y probar los dos estando solo.
  const move = async (to: -1 | 1, seat: string) => {
    await gus.getByRole('button', { name: 'Cambiar puestos' }).click()
    await derek.waitForTimeout(300)
    for (const line of [`3 16 ${to}`, '3 16 0', '1 304 1', '1 304 0']) own.command(line)
    if (await table.isVisible()) await tap(0)
    await gus.locator('.couch li', { hasText: 'Gus' }).locator('.seat', { hasText: seat }).waitFor()
    await derek.waitForTimeout(1200)
  }
  const plays = async (pad: Watch, other: Watch) => {
    const [mark, quiet] = [pad.lines.length, other.lines.length]
    own.command('1 305 1')
    own.command('1 305 0')
    await until(() => pad.lines.slice(mark).includes('1 305 0'), 'el botón de Gus en su puesto')
    assert.deepEqual(other.lines.slice(quiet), [], 'el otro puesto sigue enchufado y quieto')
  }
  await move(1, 'P2')
  await plays(p2, p1)
  await gus.getByRole('button', { name: 'Sacar a Derek' }).click()
  await derek.getByText('Te desconectaron de la sesión.').waitFor()
  await move(-1, 'P1')
  await plays(p1, p2)
  await move(1, 'P2')
  await plays(p2, p1)

  await gus.getByRole('button', { name: 'Dejar de compartir' }).click()
  await Promise.all([p1.see('gone'), p2.see('gone')])
})

// En Windows el mando de quien comparte no participa, pero sus amigos sí pueden cambiarse entre ellos.
test('dos amigos se cambian de puesto en el PC de otro', { timeout: 70_000 }, async () => {
  const lab = new Lab()
  after(() => lab.close())
  process.env.JOYJOY_LOCAL_PADS = 'ninguno'
  await lab.server()
  const owner = await lab.api('POST', 'register', { username: 'gus', name: 'Gus', password: 'contraseña-larga' })
  for (const username of ['ana', 'beto']) {
    const { cookie } = await lab.api('POST', 'register', { username, name: username, password: 'contraseña-larga' })
    await lab.api('POST', 'friends', { username }, owner.cookie)
    await lab.api('POST', 'friends', { username: 'gus' }, cookie)
  }
  const gus = await lab.app('gus', engine)
  await login(gus, lab.url, 'gus')
  await gus.getByText('Este PC', { exact: true }).waitFor()
  await gus.getByRole('button', { name: 'Compartir pantalla' }).click()
  await gus.getByRole('button', { name: 'Dejar de compartir' }).waitFor()
  const friends = []
  const pads = []
  for (const [i, name] of ['ana', 'beto'].entries()) {
    const page = await lab.page(name)
    await login(page, lab.url, name)
    await connect(page)
      await letIn(gus, name)
    await waitVideo(page)
    const pad = new Watch(lab, WINDOWS ? String(i) : `${PAD} ${i + 2}`)
    await page.evaluate(() => (window as any).__plug(0))
    await pad.see('ready 045e:028e')
    friends.push(page)
    pads.push(pad)
  }
  const [ana, beto] = friends as [typeof gus, typeof gus]
  const [p2, p3] = pads as [Watch, Watch]
  const press = async (page: typeof gus, button: number, value: number) => {
    await page.evaluate(([b, v]) => (window as any).__press(0, b, v), [button, value] as const)
    await page.waitForTimeout(80)
  }
  await press(ana, 0, 1)
  await p2.see('1 304 1')
  await press(ana, 0, 0)
  await p2.see('1 304 0')

  const focused = () => lab.main(async () => (globalThis as any).game.isFocused() as boolean)
  const seen = (name: string) => shot(name, lab)
  // Un juego a pantalla completa y siempre encima: la mesa tiene que taparlo sin quitarle el foco.
  // En Linux no hay gestor de ventanas durante las pruebas, así que basta con que tape el escritorio.
  if (WINDOWS) {
    await lab.main(async ({ BrowserWindow, app }) => {
      const game = new BrowserWindow({ fullscreen: true, alwaysOnTop: true, frame: false, title: 'Juego' })
      ;(globalThis as any).game = game
      await game.loadURL('data:text/html,<body style="background:rgb(192,48,32)">')
      app.focus({ steal: true })
      game.focus()
    })
    await until(async () => filled(await seen('juego'), GAME), 'el juego a pantalla completa')
    await until(focused, 'que el juego tenga el foco')
  }
  const before = await seen('juego')
  assert.ok(!filled(before, TABLE))
  // Con el juego delante no se puede hacer clic en la app: se pide como lo haría su botón.
  await gus.getByRole('button', { name: 'Cambiar puestos' }).dispatchEvent('click')
  const tables = [ana, beto].map((p) => p.getByRole('dialog', { name: 'Cambiar de puesto' }))
  await Promise.all(tables.map((t) => t.waitFor()))
  await until(async () => filled(await seen('mesa-amigos'), TABLE), 'la pantalla de puestos sobre el juego')
  // Una imagen de un solo color ocupa unos 5 KB: con los puestos dibujados pesa mucho más.
  await until(async () => (await screenshot(lab)).png.length > 20_000, 'los puestos dibujados')
  await seen('mesa-amigos')
  if (WINDOWS) assert.ok(await focused(), 'el juego conserva el foco')
  await press(ana, 15, 1)
  await press(ana, 15, 0)
  await press(ana, 0, 1)
  await press(beto, 14, 1)
  await press(beto, 14, 0)
  await press(beto, 0, 1)
  await Promise.all(tables.map((t) => t.waitFor({ state: 'detached' })))
  await press(ana, 0, 0)
  await press(beto, 0, 0)
  await press(ana, 2, 1)
  await p3.see('1 307 1')
  await press(beto, 3, 1)
  await p2.see('1 308 1')
  assert.ok(!p3.lines.includes('1 304 1'), 'confirmar no presiona nada en el juego')
  assert.ok(![...p2.lines, ...p3.lines].includes('gone'))
  p3.command('rumble')
  await until(() => ana.evaluate(() => (window as any).__rumbles.length > 0), 'vibración en el mando de Ana')
  await until(async () => (await seen('juego-despues')).join() === before.join(), 'que se vuelva a ver el juego')
  if (WINDOWS) assert.ok(await focused(), 'el juego sigue con el foco')
})
