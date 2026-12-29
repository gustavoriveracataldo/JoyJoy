// Compartir como lo hace Windows: captura del navegador + programa `joyjoy-input`.
// La pantalla es un lienzo de prueba y la app se simula; el resto es el código real.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { Page } from 'playwright-core'
import { BIN, connect, Lab, lights, login, PAD, sample, tone, waitVideo, Watch } from './lib.ts'

const lab = new Lab()
after(() => lab.close())

test('Windows comparte con un amigo de la lista: video, sonido, mando y confianza', { timeout: 80_000 }, async () => {
  await lab.server()
  const a = await lab.api('POST', 'register', { username: 'ana', name: 'Ana', password: 'contraseña-larga' })
  const b = await lab.api('POST', 'register', { username: 'beto', name: 'Beto', password: 'contraseña-larga' })
  await lab.api('POST', 'friends', { username: 'beto' }, a.cookie)
  await lab.api('POST', 'friends', { username: 'ana' }, b.cookie)

  const input = lab.spawn(join(BIN, 'joyjoy-input'), [])
  const sent: any[] = []
  const bridge = async (page: Page) => {
    let rest = ''
    input.stdout!.setEncoding('utf8').on('data', (d: string) => {
      const lines = (rest + d).split('\n')
      rest = lines.pop()!
      for (const l of lines) void page.evaluate((m) => (window as any).__onInput?.(m), JSON.parse(l)).catch(() => {})
    })
    await page.exposeFunction('__input', (m: any) => {
      sent.push(m)
      // El teclado y el mouse solo se comprueban hasta aquí, para no escribir en el escritorio real.
      if (m.t !== 'input') input.stdin!.write(`${JSON.stringify(m)}\n`)
    })
    await page.addInitScript(() => {
      const w = window as any
      let device: unknown = null
      w.joyjoy = {
        platform: 'windows', hostname: 'PC-ANA', engine: 'web', autoShare: localStorage.getItem('prueba') === 'auto',
        getDevice: async () => device, setDevice: async (_u: string, d: unknown) => { device = d },
        startNative: async () => {}, stopNative: async () => {}, setSharing() {}, notify() {}, changeServer() {},
        screens: async () => [{ id: 'a', name: 'Pantalla 1', thumb: '' }, { id: 'b', name: 'Pantalla 2', thumb: '' }],
        capture: async (id: string) => { w.__source = id; w.__joyjoyCapture() },
        input: (m: unknown) => w.__input(m), onInput: (f: unknown) => { w.__onInput = f },
      }
      navigator.mediaDevices.getDisplayMedia = async () => {
        const c = Object.assign(document.createElement('canvas'), { width: 1280, height: 720 })
        const g = c.getContext('2d')!
        let n = 0
        setInterval(() => {
          g.fillStyle = '#c81e1e'; g.fillRect(0, 0, 640, 720)
          g.fillStyle = '#1e3cc8'; g.fillRect(640, 0, 640, 720)
          g.fillStyle = '#fff'; g.fillRect((n++ * 8) % 1280, 600, 60, 60)
        }, 16)
        const ctx = new AudioContext()
        const osc = new OscillatorNode(ctx, { frequency: 660 })
        const out = ctx.createMediaStreamDestination()
        osc.connect(out)
        osc.start()
        return new MediaStream([...c.captureStream(60).getTracks(), ...out.stream.getTracks()])
      }
    })
  }
  const ana = await lab.page('ana', bridge)
  await login(ana, lab.url, 'ana')
  await ana.getByText('Este PC', { exact: true }).waitFor()
  await ana.getByText('Windows · Listo para compartir').waitFor()
  await ana.getByRole('button', { name: 'Compartir pantalla' }).click()
  await ana.getByRole('button', { name: 'Pantalla 2' }).click()
  await ana.getByRole('button', { name: 'Dejar de compartir' }).waitFor()
  assert.equal(await ana.evaluate(() => (window as any).__source), 'b')

  const beto = await lab.page('beto')
  await login(beto, lab.url, 'beto')
  await connect(beto)
  // Mientras espera, Ana cambia lo que puede usar y lo deja entrar siempre: entra al guardar.
  await ana.getByRole('button', { name: 'Aceptar a Beto' }).waitFor()
  const access = ana.getByRole('dialog', { name: 'Acceso de Beto' })
  await ana.getByRole('button', { name: 'Acceso de Beto' }).click()
  for (const name of ['Teclado', 'Mouse']) await access.getByRole('switch', { name }).click()
  await access.getByLabel('Dejarle entrar siempre').check()
  await access.getByRole('button', { name: 'Guardar' }).click()
  await waitVideo(beto)
  const [left, right] = await sample(beto, [[0.25, 0.3], [0.75, 0.3]])
  console.log('# colores:', JSON.stringify([left, right]))
  assert.ok(left![0]! > 170 && left![2]! < 70 && right![2]! > 170 && right![0]! < 70)
  const { hz } = await tone(beto)
  assert.ok(Math.abs(hz - 660) < 12, `sonido: ${hz} Hz`)

  const pad = new Watch(lab, `${PAD} 2`)
  await beto.evaluate(() => (window as any).__plug(0))
  await pad.see('ready 045e:028e')
  await ana.locator('.couch li:not([data-free]) .seat', { hasText: 'P2' }).waitFor()
  await beto.evaluate(() => (window as any).__press(0, 3, 1))
  await pad.see('1 308 1') // botón Y
  await lights(ana, 'Beto', 'Mando', true)
  await beto.evaluate(() => (window as any).__press(0, 3, 0))
  await pad.see('1 308 0')
  await lights(ana, 'Beto', 'Mando', false)

  await beto.keyboard.press('KeyW')
  await ana.waitForTimeout(300)
  const keys = sent.filter((m) => m.t === 'input').map((m) => JSON.parse(m.d)).filter((m) => m.t === 'key')
  assert.deepEqual(keys, [{ t: 'key', c: 'KeyW', d: true }, { t: 'key', c: 'KeyW', d: false }])

  // Ana le quita el teclado desde la lista de amigos, con Beto conectado: rige al instante.
  if (process.env.SHOTS) await ana.screenshot({ path: join(process.env.SHOTS, 'permisos.png') })
  await ana.getByRole('button', { name: 'Acceso de Beto' }).click()
  const dialog = ana.getByRole('dialog', { name: 'Acceso de Beto' })
  await dialog.getByRole('switch', { name: 'Teclado' }).click()
  if (process.env.SHOTS) await ana.screenshot({ path: join(process.env.SHOTS, 'acceso.png') })
  await dialog.getByRole('button', { name: 'Guardar' }).click()
  await ana.locator('.couch').getByRole('switch', { name: 'Teclado', checked: false }).waitFor()
  const last = sent.filter((m) => m.t === 'perms').at(-1)
  assert.deepEqual(last.perms, { audio: true, gamepad: true, keyboard: false, mouse: true })

  // Es de confianza: al volver entra sin que Ana tenga que aceptar.
  await beto.getByRole('button', { name: 'Menú de JoyJoy' }).click()
  await beto.getByRole('button', { name: 'Salir' }).click()
  await connect(beto)
  await waitVideo(beto)

  // Al volver a abrir la app comparte sola, con la última pantalla elegida y sin preguntar.
  await ana.evaluate(() => localStorage.setItem('prueba', 'auto'))
  await ana.reload()
  await ana.getByRole('button', { name: 'Dejar de compartir' }).waitFor()
  assert.equal(await ana.evaluate(() => (window as any).__source), 'b')
})
