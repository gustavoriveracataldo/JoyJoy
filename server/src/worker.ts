// El servidor en Cloudflare: el mismo de siempre dentro de un solo Durable Object, que mantiene las conexiones abiertas
// y guarda la base de datos. Cabe en el plan gratuito aunque esté conectado todo el día.
import { type App, cacheFor, createApp, SECURITY_HEADERS } from './app.ts'
import { readConfig } from './config.ts'
import { openDb } from './db.ts'

// Lo que se usa de Cloudflare. Sus tipos completos chocan con los de Node.
interface CloudSocket extends WebSocket { accept(): void }
declare const WebSocketPair: new () => { 0: CloudSocket; 1: CloudSocket }
interface Fetcher { fetch(req: Request): Promise<Response> }
interface Env { ASSETS: Fetcher; SERVER: { idFromName(name: string): unknown; get(id: unknown): Fetcher } }
interface State { storage: { sql: { exec(sql: string, ...params: unknown[]): { toArray(): unknown[] } } } }

export class Server {
  #app: App
  constructor({ storage: { sql } }: State, env: Env) {
    const db = openDb({ exec: (script) => void sql.exec(script), all: (text, params) => sql.exec(text, ...params).toArray() })
    this.#app = createApp(db, readConfig(env as unknown as Record<string, unknown>))
  }
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('upgrade') !== 'websocket') return this.#app.fetch(req, req.headers.get('cf-connecting-ip') ?? '?')
    const attach = await this.#app.upgrade(req)
    if (attach instanceof Response) return attach
    const { 0: theirs, 1: ws } = new WebSocketPair()
    ws.accept()
    const { message, close } = attach({
      get open() { return ws.readyState === WebSocket.OPEN }, send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason),
    })
    ws.addEventListener('message', (e) => message(String(e.data)))
    ws.addEventListener('error', close)
    ws.addEventListener('close', () => {
      close()
      // Completa el cierre que empezó el otro lado.
      if (ws.readyState !== WebSocket.CLOSED) try { ws.close() } catch { /* ya estaba cerrado */ }
    })
    const protocol = req.headers.get('sec-websocket-protocol')?.split(',')[0]?.trim()
    return new Response(null, { status: 101, webSocket: theirs, headers: protocol ? { 'sec-websocket-protocol': protocol } : {} } as ResponseInit)
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url)
    if (pathname.startsWith('/api/') || pathname.startsWith('/ws')) return env.SERVER.get(env.SERVER.idFromName('joyjoy')).fetch(req)
    const file = await env.ASSETS.fetch(req)
    const res = new Response(file.body, file)
    for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, 'cache-control': cacheFor(pathname) })) res.headers.set(k, v)
    return res
  },
}
