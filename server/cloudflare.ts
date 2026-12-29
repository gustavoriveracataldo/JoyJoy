// Asistente de `just cloudflare`: publica el servidor en tu cuenta de Cloudflare, o lo actualiza sin tocar las cuentas de JoyJoy.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'

const wrangler = (args: string[], stdio: 'inherit' | 'pipe', env = {}) =>
  spawnSync(process.execPath, [join(import.meta.dirname, 'node_modules/wrangler/bin/wrangler.js'), ...args], {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'inherit'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', ...env },
  })
const title = (text: string) => console.log(`\n\x1b[1;33m${text}\x1b[0m`)
const stop = (text: string): never => {
  console.log(`\n\x1b[31m${text}\x1b[0m`)
  process.exit(1)
}

title('1. Tu cuenta de Cloudflare')
const loggedIn = () => (JSON.parse(wrangler(['whoami', '--json'], 'pipe').stdout || '{}') as { loggedIn?: boolean }).loggedIn
if (!loggedIn()) {
  console.log('Si no tienes cuenta, créala gratis en https://dash.cloudflare.com/sign-up y confirma tu correo.')
  console.log('Después abre el enlace largo que aparece abajo y presiona «Allow».\n')
  // Solo lo necesario para publicar: sin esto pide permiso para toda la cuenta, incluida la facturación.
  wrangler(['login', '--browser=false', '--scopes', 'account:read', 'user:read', 'workers:write', 'workers_scripts:write'], 'inherit')
  if (!loggedIn()) stop('No se pudo entrar a Cloudflare. Ejecuta de nuevo: just cloudflare')
}
console.log('  ✓ Conectado a Cloudflare')

title('2. Publicar el servidor')
const rl = createInterface({ input: process.stdin, output: process.stdout })
const closed = /^n/i.test((await rl.question('¿Se pueden crear cuentas nuevas en JoyJoy? Responde n cuando ya estén todos tus amigos. (S/n): ')).trim())
rl.close()
console.log('\nLa primera vez, Cloudflare pide elegir un subdominio (workers.dev). Será parte de la dirección y la verá cualquiera: no pongas tu nombre real.\n')
const dir = mkdtempSync(join(tmpdir(), 'joyjoy-'))
const output = join(dir, 'salida')
const { status } = wrangler(['deploy', '--var', `REGISTRATION:${closed ? 'closed' : 'open'}`], 'inherit', { WRANGLER_OUTPUT_FILE_PATH: output })
if (status !== 0) stop('No se pudo publicar. Arriba dice por qué.')
const deploy = readFileSync(output, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { type: string; targets?: string[] }).find((l) => l.type === 'deploy')
rmSync(dir, { recursive: true, force: true })
const target = deploy?.targets?.find((t) => t.includes('.workers.dev')) ?? stop('Se publicó, pero Cloudflare no dijo en qué dirección.')
const url = new URL(target.startsWith('http') ? target : `https://${target}`).origin
writeFileSync(join(import.meta.dirname, '../app/server.json'), `${JSON.stringify({ url })}\n`)

// Una dirección recién creada puede tardar en existir para todos.
process.stdout.write('\nEsperando a que responda')
for (let i = 0; !(await fetch(`${url}/api/state`).then((r) => r.ok, () => false)); i++) {
  if (i === 100) stop(`${url} todavía no responde. Prueba abrirla en el navegador dentro de unos minutos.`)
  process.stdout.write('.')
  await new Promise((r) => setTimeout(r, 3000))
}
title('Listo')
console.log(`Tu servidor es ${url} y la app ya viene con esa dirección.`)
