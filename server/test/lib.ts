import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.ts'
import { readConfig } from '../src/config.ts'
import { openDb } from '../src/db.ts'
import { serve, sqliteFile } from '../src/node.ts'

export async function until(ok: () => unknown, what: string, ms = 5000) {
  for (const end = Date.now() + ms; !(await ok());) {
    if (Date.now() > end) throw new Error(`no ocurrió: ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

/** El servidor con esas opciones: en Node, o con RUNTIME=cloudflare en el mismo motor que usa Cloudflare. */
export async function start(env: Record<string, string>): Promise<{ url: string; close: () => Promise<unknown> }> {
  if (process.env.RUNTIME !== 'cloudflare') {
    const { server, close } = serve(createApp(openDb(sqliteFile()), readConfig(env)), { trustProxy: false })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close }
  }
  const port = await new Promise<number>((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo
      s.close(() => ok(port))
    })
  })
  const dir = mkdtempSync(join(tmpdir(), 'jj-'))
  writeFileSync(join(dir, 'env'), Object.entries(env).map(([k, v]) => `${k}="${v}"\n`).join(''))
  const child = spawn('npx', ['wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0', '--persist-to', dir, '--env-file', join(dir, 'env'), '--show-interactive-dev-session=false', '--log-level', 'error'], {
    cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'inherit', 'inherit'], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
  })
  const url = `http://127.0.0.1:${port}`
  await until(() => fetch(`${url}/api/state`).then((r) => r.ok, () => false), 'servidor de Cloudflare', 40_000)
  return {
    url,
    async close() {
      const gone = new Promise((r) => child.once('exit', r))
      process.kill(-child.pid!, 'SIGTERM')
      await gone
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
}

/** Hace de repetidor de Cloudflare. */
export async function fakeRelay() {
  const relay = { url: '', asked: 0, close: () => new Promise((r) => server.close(r)) }
  const server = createServer((req, res) => {
    const ok = req.url === '/v1/turn/keys/llave/credentials/generate-ice-servers' && req.headers.authorization === 'Bearer k1'
    relay.asked++
    res.writeHead(ok ? 201 : 401, { connection: 'close' }).end(JSON.stringify({ iceServers: [{ urls: ['stun:repetidor'] }, { urls: ['turn:repetidor?transport=udp'], username: 'u', credential: 'clave' }] }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  relay.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return relay
}
