import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'

const root = join(import.meta.dirname, '..')
export const WINDOWS = process.platform === 'win32'
const electronPath = join(root, 'app/node_modules/electron/dist', WINDOWS ? 'electron.exe' : 'electron')
const flags = WINDOWS ? [] : ['--no-sandbox', '--disable-gpu', '--ozone-platform=x11']
// Los mandos enchufados de verdad en este equipo no participan en las pruebas.
process.env.JOYJOY_LOCAL_PADS ??= 'ninguno'
// Ni se confunden los virtuales con los de una partida en curso, o de otra prueba.
export const PAD = (process.env.JOYJOY_PAD_NAME = `JoyJoy prueba ${hostname()} ${process.pid} pad`)
export const BIN = process.env.JOYJOY_BIN ?? '/target/release'

export class Lab {
  dir = mkdtempSync(join(tmpdir(), 'joyjoy-'))
  url = ''
  #children: ChildProcess[] = []
  #apps: ElectronApplication[] = []
  #browser?: ElectronApplication

  spawn(cmd: string, args: string[], env: Record<string, string> = {}) {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    this.#children.push(child)
    return child
  }
  /** Con RUNTIME=cloudflare corre en el mismo motor que usa Cloudflare. */
  async server() {
    const port = await new Promise<number>((ok) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const { port } = s.address() as { port: number }
        s.close(() => ok(port))
      })
    })
    this.url = `http://localhost:${port}`
    // Sin STUN: las pruebas no dependen de internet.
    const env: Record<string, string> = { STUN_URLS: '', REGISTRATION: 'open' }
    const web = process.env.WEB_DIR ?? join(root, 'web/dist')
    if (process.env.RUNTIME === 'cloudflare') {
      const vars = join(this.dir, 'env')
      writeFileSync(vars, Object.entries(env).map(([k, v]) => `${k}="${v}"\n`).join(''))
      this.spawn(process.execPath, [join(root, 'server/node_modules/wrangler/bin/wrangler.js'), 'dev', '--cwd', join(root, 'server'), '--assets', web, '--ip', '127.0.0.1', '--port', String(port),
        '--inspector-port', '0', '--persist-to', join(this.dir, 'data'), '--env-file', vars, '--show-interactive-dev-session=false', '--log-level', 'error'], { WRANGLER_SEND_METRICS: 'false', CI: '1' })
    } else {
      this.spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'server/src/main.ts')], { ...env, PORT: String(port), DATA_DIR: join(this.dir, 'data'), WEB_DIR: web })
    }
    await until(() => fetch(`${this.url}/api/state`).then((r) => r.ok, () => false), 'servidor', 40_000)
  }
  /** Llama a la API y devuelve también la cookie de sesión. */
  async api(method: string, path: string, body: unknown, cookie = '') {
    const r = await fetch(`${this.url}/api/${path}`, { method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) })
    if (!r.ok) throw new Error(`${path}: ${await r.text()}`)
    return { body: (await r.json()) as any, cookie: r.headers.getSetCookie()[0]?.split(';')[0] ?? cookie }
  }
  async page(name: string, init?: (page: Page) => Promise<unknown>): Promise<Page> {
    if (!this.#browser) {
      this.#browser = await _electron.launch({ executablePath: electronPath, args: [...flags, `--user-data-dir=${join(this.dir, 'browser')}`, join(import.meta.dirname, 'browser.cjs')] })
      this.#apps.push(this.#browser)
    }
    const opened = this.#browser.waitForEvent('window')
    await this.#browser.evaluate((_e, name) => (globalThis as any).openWindow(name), name)
    return this.#prepare(await opened, name, init)
  }
  async app(name: string, engine: 'native' | 'web', source: 'source' | 'video' = 'source', autoShare = false): Promise<Page> {
    const app = await _electron.launch({
      // JOYJOY_APP permite probar la app ya empaquetada en vez del código fuente.
      executablePath: process.env.JOYJOY_APP ?? electronPath, args: process.env.JOYJOY_APP ? flags : [...flags, join(root, 'app')],
      env: { ...process.env, JOYJOY_PROFILE: join(this.dir, name), JOYJOY_SERVER: this.url, JOYJOY_TEST_SOURCE: source, JOYJOY_ENGINE: engine, JOYJOY_AUTOSHARE: autoShare ? 'si' : 'no' } as Record<string, string>,
    })
    this.#apps.push(app)
    return this.#prepare(await app.firstWindow(), name)
  }
  /** Un mando enchufado en este PC, que el motor puede tomar. */
  fakePad(name: string, kind: 'xbox' | '8bitdo') {
    return new Watch(this, name, 'padfake', kind)
  }
  /** Ejecuta algo en el proceso principal del navegador de pruebas. */
  main<T>(f: (electron: typeof import('electron')) => Promise<T>): Promise<T> {
    return this.#browser!.evaluate(f)
  }
  async #prepare(page: Page, name: string, init?: (page: Page) => Promise<unknown>) {
    page.setDefaultTimeout(15_000)
    page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && console.log(`[${name}] ${m.text()}`))
    page.on('pageerror', (e) => console.log(`[${name}] ${e.stack}`))
    await page.addInitScript(fakePads)
    await init?.(page)
    return page
  }
  async close() {
    await Promise.all(this.#apps.map((a) => a.close().catch(() => {})))
    for (const c of this.#children) c.kill()
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

/** Mandos simulados: `__pads` reemplaza lo que vería el navegador al enchufar uno de verdad. */
function fakePads() {
  const w = window as any
  w.__pads = [null, null, null, null]
  w.__rumbles = []
  navigator.getGamepads = () => w.__pads
  document.hasFocus = () => true
  w.__plug = (i: number) => {
    w.__pads[i] = {
      index: i, id: 'Mando de prueba', connected: true, mapping: 'standard', axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
      vibrationActuator: { playEffect: async (_t: string, e: unknown) => void w.__rumbles.push(e) },
    }
  }
  w.__press = (i: number, b: number, value: number) => { w.__pads[i].buttons[b] = { pressed: value > 0, value } }
}

export async function until(check: () => unknown, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`se agotó el tiempo esperando: ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

export async function login(page: Page, url: string, username: string) {
  await page.goto(url)
  await page.getByLabel('Usuario').fill(username)
  await page.getByLabel('Contraseña').fill('contraseña-larga')
  await page.getByRole('button', { name: 'Entrar' }).click()
  await page.getByRole('heading', { name: 'Amigos' }).waitFor()
}

/** Acepta a quien espera en la sección de amigos. */
export const letIn = (host: Page, name: string) => host.locator('[aria-labelledby=friends]').getByRole('button', { name: `Aceptar a ${name}`, exact: true }).click()
export const connect = (guest: Page) => guest.getByRole('button', { name: /^Conectar con / }).click()

/** El icono de un permiso se enciende mientras esa persona lo usa, y se apaga al soltar. */
export async function lights(host: Page, guest: string, name: string, on: boolean) {
  const icon = host.getByRole('group', { name: `Permisos de ${guest}` }).getByRole('switch', { name })
  await until(async () => ((await icon.getAttribute('data-active')) !== null) === on, `${name} de ${guest} ${on ? 'encendido' : 'apagado'}`, 3000)
}

export async function waitVideo(page: Page) {
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return v && v.videoWidth > 0 && v.getVideoPlaybackQuality().totalVideoFrames > 10
  })
}
/** Color promedio en puntos relativos del video. */
export const sample = (page: Page, points: [number, number][]) =>
  page.evaluate((points) => {
    const v = document.querySelector('video')!
    const c = new OffscreenCanvas(v.videoWidth, v.videoHeight)
    const g = c.getContext('2d')!
    g.drawImage(v, 0, 0)
    return points.map(([x, y]) => [...g.getImageData(Math.round(x * c.width), Math.round(y * c.height), 1, 1).data].slice(0, 3))
  }, points)

export async function framesPerSecond(page: Page, ms = 3000) {
  const count = () => page.evaluate(() => [document.querySelector('video')!.getVideoPlaybackQuality().totalVideoFrames, performance.now()] as const)
  const [a, t0] = await count()
  await page.waitForTimeout(ms)
  const [b, t1] = await count()
  return ((b - a) * 1000) / (t1 - t0)
}
/** Frecuencia dominante del sonido que recibe quien mira. */
export const tone = (page: Page) =>
  page.evaluate(async () => {
    const stream = document.querySelector('audio')!.srcObject as MediaStream
    const ctx = new AudioContext()
    const an = ctx.createAnalyser()
    an.fftSize = 8192
    ctx.createMediaStreamSource(stream).connect(an)
    await new Promise((r) => setTimeout(r, 800))
    const bins = new Float32Array(an.frequencyBinCount)
    an.getFloatFrequencyData(bins)
    const max = bins.indexOf(Math.max(...bins))
    return { hz: (max * ctx.sampleRate) / an.fftSize, db: bins[max]! }
  })

/** Lo que se ve en la pantalla del PC, con todas sus ventanas: la imagen y el color de sus esquinas, empezando por la inferior izquierda. */
export async function screenshot(lab: Lab) {
  const [png, corners] = await lab.main(async ({ desktopCapturer }) => {
    const [source] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1360, height: 860 } })
    const image = source!.thumbnail
    const { width, height } = image.getSize()
    const pixels = image.getBitmap()
    const at = (x: number, y: number) => {
      const [b, g, r] = pixels.subarray((width * y + x) * 4)
      return [r!, g!, b!]
    }
    const [right, bottom] = [width - 4, height - 4]
    return [image.toPNG().toString('base64'), [at(3, bottom), at(3, 3), at(right, 3), at(right, bottom)]] as const
  })
  return { png: Buffer.from(png, 'base64'), corners }
}

/** Un programa auxiliar con el que se habla por líneas: imprime lo que ve y recibe órdenes. */
export class Watch {
  lines: string[] = []
  #child: ChildProcess
  /** Por omisión toma en exclusiva un dispositivo virtual y registra sus eventos (ver native/examples/padwatch.rs). */
  constructor(lab: Lab, name: string, tool = 'padwatch', ...args: string[]) {
    this.#child = lab.spawn(join(BIN, 'examples', tool), [name, ...args])
    let rest = ''
    this.#child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      const parts = (rest + d).split('\n')
      rest = parts.pop()!
      this.lines.push(...parts)
    })
  }
  see(line: string | RegExp, ms?: number) {
    return until(() => this.lines.some((l) => (typeof line === 'string' ? l === line : line.test(l))), `evento ${line} (llegó: ${this.lines.join(', ')})`, ms)
  }
  command(text: string) {
    this.#child.stdin!.write(`${text}\n`)
  }
}

