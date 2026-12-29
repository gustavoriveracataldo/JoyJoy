// Icono real de cada app con sonido, el mismo que muestra el escritorio.
import { app, nativeImage, shell } from 'electron'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'

const SIZE = 64
/** Los iconos no cambian seguido, pero se pueden instalar apps con JoyJoy abierto. */
const FRESH = 60_000
const env = process.env

const list = (dir) => readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])
const url = (image) => (image.isEmpty() ? null : image.resize({ height: SIZE, quality: 'best' }).toDataURL())
const lower = (text) => text.toLowerCase()

// ---------------------------------------------------------------- Linux: archivos .desktop y temas de iconos
const data = [...new Set([
  env.XDG_DATA_HOME || join(homedir(), '.local/share'), join(homedir(), '.local/share/flatpak/exports/share'), '/var/lib/flatpak/exports/share',
  ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':').filter(isAbsolute),
])]
const SIZES = ['128x128', '96x96', '64x64', '256x256', '192x192', '512x512', '48x48', 'scalable']
const FOLDERS = [
  ...data.flatMap((d) => SIZES.map((s) => join(d, 'icons/hicolor', s, 'apps'))),
  ...data.flatMap((d) => ['breeze/apps/48', 'breeze/apps/64', 'Adwaita/scalable/apps'].map((t) => join(d, 'icons', t))),
  ...data.map((d) => join(d, 'pixmaps')),
]

async function picture(file) {
  const { size } = await stat(file)
  if (extname(file) !== '.svg') return url(nativeImage.createFromPath(file))
  return size < 300_000 ? `data:image/svg+xml;base64,${(await readFile(file)).toString('base64')}` : null
}
async function themed(name) {
  if (isAbsolute(name)) return picture(name).catch(() => null)
  if (name.includes('/')) return null
  for (const dir of FOLDERS) {
    for (const ext of ['png', 'svg']) {
      const found = await picture(join(dir, `${name}.${ext}`)).catch(() => null)
      if (found) return found
    }
  }
  return null
}

/** Cada app instalada: los nombres por los que se la puede reconocer y su icono. */
async function installed() {
  const files = (await Promise.all(data.map((d) => list(join(d, 'applications'))))).flat().filter((f) => f.name.endsWith('.desktop'))
  return Promise.all(files.map(async (f) => {
    const text = await readFile(join(f.parentPath, f.name), 'utf8').catch(() => '')
    const main = text.split(/^\[(?!Desktop Entry\])/m)[0]
    const field = (key) => main.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1].trim() ?? ''
    const id = f.name.slice(0, -'.desktop'.length)
    const [first = '', quoted] = field('Exec').match(/^"([^"]+)"|^\S+/) ?? []
    const program = basename(quoted ?? first)
    // `env`, `flatpak` y otros lanzadores no dicen qué app es.
    const launcher = ['env', 'flatpak', 'steam', 'sh', 'bash', 'python3', 'waydroid'].includes(program)
    return { names: [id, field('StartupWMClass'), field('Name'), launcher ? '' : program, id.split('.').at(-1)].map(lower), icon: field('Icon') }
  }))
}

// ---------------------------------------------------------------- Windows: el ejecutable, o el menú Inicio si está cerrada
async function shortcuts() {
  const menus = [env.APPDATA, env.ProgramData].filter(Boolean).map((d) => join(d, 'Microsoft/Windows/Start Menu/Programs'))
  const files = (await Promise.all(menus.map(list))).flat().filter((f) => lower(f.name).endsWith('.lnk'))
  return files.map((f) => ({ names: [lower(f.name.slice(0, -4))], icon: join(f.parentPath, f.name) }))
}
async function fromShortcut(file) {
  const { icon, target } = shell.readShortcutLink(file)
  const own = icon && lower(extname(icon)) === '.ico' ? url(nativeImage.createFromPath(icon)) : null
  return own ?? fromProgram(target)
}
const fromProgram = async (file) => url(await app.getFileIcon(file, { size: 'large' }))

// ---------------------------------------------------------------- búsqueda
const windows = process.platform === 'win32'
let known
let since = 0
const found = new Map()

async function look({ key, name }, hints) {
  for (const hint of hints) {
    const image = await (windows ? fromProgram(hint) : themed(hint)).catch(() => null)
    if (image) return image
  }
  if (!known || Date.now() - since > FRESH) [known, since] = [windows ? shortcuts() : installed(), Date.now()]
  const apps = await known
  for (const wanted of [...hints, key, name].filter(Boolean).map(lower)) {
    for (const { icon } of apps.filter((a) => a.icon && a.names.includes(wanted))) {
      const image = await (windows ? fromShortcut(icon) : themed(icon)).catch(() => null)
      if (image) return image
    }
  }
  return windows ? null : themed(basename(key))
}

/** Imagen como `data:`, o `null` si no se encuentra. `hints` viene de `--audio-apps` (ver App::icon en native/src/audio/mod.rs). */
export function appIcon(which, hints = []) {
  const id = `${which.key} ${hints.join(' ')}`
  const last = found.get(id)
  if (last && (last.image || Date.now() - last.at < FRESH)) return last.wait
  const entry = { at: Date.now(), image: null }
  entry.wait = look(which, hints).catch(() => null).then((image) => (entry.image = image))
  found.set(id, entry)
  return entry.wait
}
