// Silenciar apps: el amigo deja de oír «Discord» y sigue oyendo el juego.
// En Linux, con PipeWire de verdad y los dos motores. En Windows necesita una salida de sonido.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Page } from 'playwright-core'
import { BIN, connect, Lab, letIn, login, until, waitVideo, WINDOWS } from './lib.ts'

const lab = new Lab()
after(() => lab.close())
const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const GAME = 440
const DISCORD = 1000

/** Una app cualquiera que emite un tono continuo. El sistema la conoce por el nombre de su ejecutable. */
function play(program: string, hz: number) {
  if (WINDOWS) {
    copyFileSync(join(BIN, 'examples/tone.exe'), join(lab.dir, `${program}.exe`))
    return lab.spawn(join(lab.dir, `${program}.exe`), [String(hz)])
  }
  const seconds = 100
  const pcm = new Float32Array(48_000 * seconds)
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((i * hz * 2 * Math.PI) / 48_000) * 0.2
  writeFileSync(join(lab.dir, `${program}.raw`), pcm)
  copyFileSync('/usr/bin/pacat', join(lab.dir, program))
  lab.spawn(join(lab.dir, program), ['--playback', '--raw', '--format=float32le', '--rate=48000', '--channels=1', join(lab.dir, `${program}.raw`)])
}

async function linuxSound() {
  const runtime = join(lab.dir, 'run')
  mkdirSync(runtime, { mode: 0o700 })
  Object.assign(process.env, { XDG_RUNTIME_DIR: runtime, PULSE_SERVER: `unix:${runtime}/pulse/native`, PULSE_RUNTIME_PATH: join(runtime, 'pulse') })
  lab.spawn('pipewire', [])
  await until(() => existsSync(join(runtime, 'pipewire-0')), 'PipeWire')
  lab.spawn('wireplumber', [])
  lab.spawn('pipewire-pulse', [])
  await until(() => { try { return run('pactl', 'info') } catch { return false } }, 'servidor de sonido')
  run('pactl', 'load-module', 'module-null-sink', 'sink_name=parlantes')
  run('pactl', 'set-default-sink', 'parlantes')
}

before(async () => {
  if (!WINDOWS) await linuxSound()
  if (!WINDOWS) {
    // «juego» está instalado en este PC, con su icono: un cuadrado amarillo.
    const data = (process.env.XDG_DATA_HOME = join(lab.dir, 'data-home'))
    mkdirSync(join(data, 'applications'), { recursive: true })
    mkdirSync(join(data, 'icons/hicolor/scalable/apps'), { recursive: true })
    writeFileSync(join(data, 'applications/org.prueba.Cosa.desktop'), '[Desktop Entry]\nName=Un juego\nExec=/opt/algo/juego --pantalla %U\nIcon=org.prueba.Cosa\n[Desktop Action x]\nIcon=otro\n')
    writeFileSync(join(data, 'icons/hicolor/scalable/apps/org.prueba.Cosa.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#ffd23f"/></svg>')
  }
  play('juego', GAME)
  play('Discord', DISCORD)
  await lab.server()
})

/** Volumen en dB de cada tono, tal como le llega al amigo. */
const levels = (page: Page) =>
  page.evaluate(async (tones) => {
    const w = window as any
    if (!w.__an) {
      const ctx = new AudioContext()
      w.__an = ctx.createAnalyser()
      w.__an.fftSize = 8192
      w.__an.smoothingTimeConstant = 0
      ctx.createMediaStreamSource(document.querySelector('audio')!.srcObject as MediaStream).connect(w.__an)
    }
    await new Promise((r) => setTimeout(r, 400))
    const bins = new Float32Array(w.__an.frequencyBinCount)
    w.__an.getFloatFrequencyData(bins)
    return tones.map((hz) => Math.round(Math.max(...bins.slice(Math.round((hz * 8192) / 48_000) - 3, Math.round((hz * 8192) / 48_000) + 4)), ))
  }, [GAME, DISCORD])

async function hears(page: Page, game: boolean, discord: boolean, what: string) {
  let last: number[] = []
  const right = async () => {
    last = await levels(page)
    return [game, discord].every((on, i) => (on ? last[i]! > -40 : last[i]! < -75))
  }
  // Debe cumplirse de forma sostenida, no por un corte momentáneo.
  await until(async () => (await right()) && (await right()) && (await right()), `${what} (juego y Discord a ${last} dB)`).catch((e) => {
    throw new Error(`${e.message}; al final ${last} dB`)
  })
  console.log(`# ${what}: juego ${last[0]} dB, Discord ${last[1]} dB`)
}

async function setHeard(page: Page, app: string, on: boolean) {
  await page.locator('.host', { hasText: 'Este PC' }).getByRole('button', { name: 'Ajustes' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('tab', { name: 'Sonido' }).click()
  await dialog.getByRole('switch', { name: 'Juego' }).waitFor()
  assert.equal(await dialog.getByRole('switch', { name: /joyjoy|electron/i }).count(), 0)
  // Se ve su icono de verdad, y no el genérico.
  const icon = dialog.getByRole('switch', { name: 'Juego' }).locator('img')
  await until(() => icon.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 0), 'icono del juego')
  await dialog.getByRole('switch', { name: app, checked: !on }).click()
  if (process.env.SHOTS && !on) await page.screenshot({ path: join(process.env.SHOTS, 'sonido.png') })
  await dialog.getByRole('button', { name: 'Guardar' }).click()
  await dialog.waitFor({ state: 'detached' })
}

for (const engine of (process.env.ENGINE?.split(',') ?? (WINDOWS ? ['web'] : ['native', 'web'])) as ('native' | 'web')[]) {
  test(`el amigo no oye las apps silenciadas (${engine})`, { timeout: 90_000 }, async () => {
    const [ana, beto] = [`ana-${engine}`, `beto-${engine}`]
    const cookies = []
    for (const username of [ana, beto]) cookies.push((await lab.api('POST', 'register', { username, name: username, password: 'contraseña-larga' })).cookie)
    await lab.api('POST', 'friends', { username: beto }, cookies[0])
    await lab.api('POST', 'friends', { username: ana }, cookies[1])
    const [me, friend] = await Promise.all([lab.app(ana, engine, 'video'), lab.app(beto, 'web')])
    await Promise.all([login(me, lab.url, ana), login(friend, lab.url, beto)])
    await me.getByRole('button', { name: 'Compartir pantalla' }).click()
    await connect(friend)
    await letIn(me, beto)
    await waitVideo(friend)
    await hears(friend, true, true, 'sin silenciar nada')

    await setHeard(me, 'Discord', false)
    await hears(friend, true, false, 'Discord silenciado')
    // La app del amigo suena en este mismo PC de prueba: JoyJoy no debe capturarse a sí mismo.
    if (!WINDOWS) assert.match(run('pactl', 'list', 'sink-inputs'), /application\.process\.binary = "(electron|joyjoy)"/)
    const apps = JSON.parse(run(join(BIN, WINDOWS ? 'joyjoy-input.exe' : 'joyjoy-host'), '--audio-apps')) as { key: string; name: string }[]
    assert.ok(apps.length >= 2)
    // Sin mirar las rutas de los iconos: la carpeta de esta prueba también se llama joyjoy.
    for (const { key, name } of apps) assert.doesNotMatch(`${key} ${name}`, /joyjoy|electron/i)

    await setHeard(me, 'Discord', true)
    await hears(friend, true, true, 'Discord de vuelta')

    // Se recuerda: al volver a compartir, Discord sigue fuera desde el principio.
    await setHeard(me, 'Juego', false)
    await hears(friend, false, true, 'juego silenciado')
    await friend.getByRole('button', { name: 'Menú de JoyJoy' }).click()
    await friend.getByRole('button', { name: 'Salir' }).click()
    await me.getByRole('button', { name: 'Dejar de compartir' }).click()
    await me.reload()
    await setHeard(me, 'Juego', true)
  })
}
