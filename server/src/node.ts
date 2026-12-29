// El servidor en un PC: HTTP y WebSocket de Node, la interfaz desde una carpeta y la base de datos en un archivo.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { type WebSocket, WebSocketServer } from 'ws'
import { type App, cacheFor, SECURITY_HEADERS } from './app.ts'
import type { Sql } from './db.ts'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
}

export function sqliteFile(path = ':memory:'): Sql {
  const db = new DatabaseSync(path)
  if (path !== ':memory:') db.exec('pragma journal_mode = wal')
  return { exec: (script) => db.exec(script), all: (sql, params) => db.prepare(sql).all(...params) }
}

/** `trustProxy`: hay un proxy delante que dice de quién es cada petición y si llegó por HTTPS. */
export function serve(app: App, { webDir, trustProxy }: { webDir?: string; trustProxy: boolean }) {
  const toRequest = (req: IncomingMessage) => {
    const https = trustProxy && req.headers['x-forwarded-proto'] === 'https'
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    return new Request(new URL(req.url ?? '/', `http${https ? 's' : ''}://${req.headers.host}`), {
      method: req.method, headers: Object.entries(req.headersDistinct).flatMap(([k, all]) => (all ?? []).map((v): [string, string] => [k, v])),
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
    })
  }
  const ipOf = (req: IncomingMessage) =>
    (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim()) || (req.socket.remoteAddress ?? '?')

  async function file(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (!webDir || (req.method !== 'GET' && req.method !== 'HEAD')) return void res.writeHead(webDir ? 405 : 404).end()
    let path = normalize(join(webDir, pathname))
    if (!path.startsWith(webDir + sep) || !(await stat(path).then((s) => s.isFile(), () => false))) path = join(webDir, 'index.html')
    res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': MIME[extname(path)] ?? 'application/octet-stream', 'cache-control': cacheFor(pathname) })
    createReadStream(path).on('error', () => res.destroy()).pipe(res)
  }

  const server = createServer(async (req, res) => {
    try {
      const request = toRequest(req)
      const { pathname } = new URL(request.url)
      if (!pathname.startsWith('/api/')) return await file(req, res, decodeURIComponent(pathname))
      const reply = await app.fetch(request, ipOf(req))
      res.statusCode = reply.status
      reply.headers.forEach((v, k) => k !== 'set-cookie' && res.setHeader(k, v))
      if (reply.headers.getSetCookie().length) res.setHeader('set-cookie', reply.headers.getSetCookie())
      res.end(Buffer.from(await reply.arrayBuffer()))
    } catch (e) {
      // Solo llega aquí lo que ni siquiera es una petición válida.
      console.error(e)
      if (res.headersSent) res.destroy()
      else res.writeHead(400).end()
    }
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  server.on('upgrade', async (req, socket, head) => {
    const refuse = (status: number) => socket.end(`HTTP/1.1 ${status} \r\nConnection: close\r\n\r\n`)
    socket.on('error', () => socket.destroy())
    try {
      const attach = await app.upgrade(toRequest(req))
      if (attach instanceof Response) return refuse(attach.status)
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        const { message, close } = attach({
          get open() { return ws.readyState === ws.OPEN }, send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason),
        })
        ws.on('message', (raw) => message(String(raw)))
        ws.on('close', close)
        ws.on('error', () => ws.terminate())
      })
    } catch (e) {
      console.error(e)
      refuse(400)
    }
  })

  return {
    server,
    async close() {
      app.close()
      for (const ws of wss.clients) ws.terminate()
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
    },
  }
}
