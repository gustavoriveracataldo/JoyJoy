// HTTP: API JSON, archivos de la interfaz y apertura de WebSockets.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import { WebSocketServer } from 'ws'
import type { Db } from './db.ts'
import { Hub } from './hub.ts'
import { hashToken, newId, newToken, pairingCode, RateLimiter } from './security.ts'
import { Store, type User } from './store.ts'
import { type Access, cleanName, cleanPerms, cleanSettings, type Config, type Identity } from './types.ts'

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

interface Guest { who: Identity; grants: Set<string>; expires: number }
interface Pairing { code: string; name: string; expires: number; token?: string }

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
}
const GUEST_HOURS = 24
const PAIR_MINUTES = 10

function cookies(req: IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => {
    const i = c.indexOf('=')
    return [c.slice(0, i).trim(), c.slice(i + 1).trim()]
  }))
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Se esperaba JSON.')
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > 16_384) throw new HttpError(413, 'La petición es demasiado grande.')
    chunks.push(chunk as Buffer)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch { /* cae al error de abajo */ }
  throw new HttpError(400, 'JSON inválido.')
}

export function createApp(db: Db, config: Config) {
  const store = new Store(db)
  const hub = new Hub(store, config)
  const guests = new Map<string, Guest>()
  const userGrants = new Map<string, Set<string>>()
  const pairings = new Map<string, Pairing>()
  const authLimit = new RateLimiter(20, 10 * 60_000)
  const codeLimit = new RateLimiter(60, 10 * 60_000)
  const pollLimit = new RateLimiter(600, 10 * 60_000)

  const clientIp = (req: IncomingMessage) => {
    const fwd = config.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() : ''
    return fwd || req.socket.remoteAddress || '?'
  }
  const isHttps = (req: IncomingMessage) => config.trustProxy && req.headers['x-forwarded-proto'] === 'https'
  /** Bloquea que otra página web use la sesión de quien la visita. */
  const sameOrigin = (req: IncomingMessage) => {
    const origin = req.headers.origin
    if (!origin) return true
    try {
      return new URL(origin).host === req.headers.host
    } catch {
      return false
    }
  }
  const setCookie = (req: IncomingMessage, res: ServerResponse, name: string, value: string, maxAge: number) =>
    res.appendHeader('set-cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`)

  const currentUser = async (req: IncomingMessage): Promise<User | null> => {
    const token = cookies(req).jj_session
    return token ? store.userBySession(token) : null
  }
  const mustUser = async (req: IncomingMessage): Promise<User> => {
    const user = await currentUser(req)
    if (!user) throw new HttpError(401, 'Inicia sesión para continuar.')
    return user
  }
  const mustOwnHost = async (user: User, id: string) => {
    const host = await store.host(id)
    if (!host || host.userId !== user.id) throw new HttpError(404, 'Ese PC no existe.')
    return host
  }
  const limit = (l: RateLimiter, req: IncomingMessage) => {
    if (!l.allow(clientIp(req))) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.')
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string[]): Promise<unknown> {
    const route = `${req.method} ${path[0] ?? ''}`
    const [, id = '', sub = ''] = path
    if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'Origen no permitido.')

    switch (route) {
      case 'POST register': {
        limit(authLimit, req)
        if (!config.registrationOpen) throw new HttpError(403, 'El registro está cerrado en este servidor.')
        const body = await readJson(req)
        const username = String(body.username ?? '').trim().toLowerCase()
        const password = String(body.password ?? '')
        if (!/^[a-z0-9_.-]{3,24}$/.test(username)) throw new HttpError(400, 'El usuario debe tener de 3 a 24 letras, números, puntos o guiones.')
        if (password.length < 8 || password.length > 200) throw new HttpError(400, 'La contraseña debe tener al menos 8 caracteres.')
        const user = await store.createUser(username, cleanName(body.name) || username, password)
        if (!user) throw new HttpError(409, 'Ese nombre de usuario ya está ocupado.')
        setCookie(req, res, 'jj_session', await store.createSession(user.id), 30 * 86400)
        return { me: user }
      }
      case 'POST login': {
        limit(authLimit, req)
        const body = await readJson(req)
        const user = await store.login(String(body.username ?? '').trim().toLowerCase(), String(body.password ?? '').slice(0, 200))
        if (!user) throw new HttpError(401, 'Usuario o contraseña incorrectos.')
        setCookie(req, res, 'jj_session', await store.createSession(user.id), 30 * 86400)
        return { me: user }
      }
      case 'POST logout': {
        const token = cookies(req).jj_session
        if (token) await store.deleteSession(token)
        setCookie(req, res, 'jj_session', '', 0)
        return {}
      }
      case 'GET state': {
        const user = await currentUser(req)
        return { state: user ? await hub.state(user.id) : null }
      }

      case 'POST friends': {
        const user = await mustUser(req)
        if (sub === 'accept') {
          if (!(await store.acceptFriend(user.id, id))) throw new HttpError(404, 'Esa solicitud ya no existe.')
          await Promise.all([hub.touch(user.id), hub.touch(id)])
          return {}
        }
        limit(codeLimit, req)
        const { otherId, error } = await store.requestFriend(user.id, String((await readJson(req)).username ?? '').trim().toLowerCase())
        if (!otherId) throw new HttpError(404, error ?? 'No se pudo agregar.')
        await Promise.all([hub.touch(user.id), hub.touch(otherId)])
        return {}
      }
      case 'PUT friends': {
        const user = await mustUser(req)
        if (sub !== 'access' || !(await store.areFriends(user.id, id))) throw new HttpError(404, 'Esa persona no está entre tus amigos.')
        const body = await readJson(req)
        const access: Access = { perms: cleanPerms(body.perms), auto: body.auto === true }
        await store.setAccess(user.id, id, access)
        await hub.accessChanged(user.id, id, access)
        return {}
      }
      case 'DELETE friends': {
        const user = await mustUser(req)
        await store.removeFriend(user.id, id)
        await hub.unfriended(user.id, id)
        return {}
      }

      // Vinculación de un PC: el host pide un código, su dueño lo aprueba desde la interfaz.
      case 'POST pair': {
        if (id === 'poll') {
          limit(pollLimit, req)
          const key = hashToken(String((await readJson(req)).secret ?? ''))
          const p = pairings.get(key)
          if (!p || p.expires < Date.now()) throw new HttpError(410, 'El código venció.')
          if (!p.token) return { pending: true }
          pairings.delete(key)
          return { token: p.token }
        }
        limit(codeLimit, req)
        const body = await readJson(req)
        for (const [k, p] of pairings) if (p.expires < Date.now()) pairings.delete(k)
        if (id === 'start') {
          if (pairings.size > 1000) throw new HttpError(503, 'Intenta de nuevo en unos minutos.')
          const secret = newToken()
          const code = pairingCode()
          pairings.set(hashToken(secret), { code, name: cleanName(body.name) || 'Mi PC', expires: Date.now() + PAIR_MINUTES * 60_000 })
          return { secret, code }
        }
        const user = await mustUser(req)
        const code = String(body.code ?? '').trim().toUpperCase()
        const p = [...pairings.values()].find((x) => x.code === code && !x.token)
        if (!p) throw new HttpError(404, 'Código incorrecto o vencido.')
        if (id === 'check') return { name: p.name }
        p.token = (await store.createHost(user.id, p.name)).token
        await hub.touch(user.id)
        return { name: p.name }
      }

      case 'PATCH hosts': {
        const user = await mustUser(req)
        const host = await mustOwnHost(user, id)
        const body = await readJson(req)
        const next = { ...host, name: cleanName(body.name) || host.name, settings: cleanSettings(body.settings, host.settings) }
        await store.updateHost(host.id, next.name, next.settings)
        await hub.hostChanged(next)
        return {}
      }
      case 'DELETE hosts': {
        const user = await mustUser(req)
        const host = await mustOwnHost(user, id)
        await store.deleteHost(host.id)
        await hub.hostDeleted(host)
        return {}
      }
      case 'POST hosts': {
        const user = await mustUser(req)
        if (!id) {
          // La app registra el PC donde se inició sesión.
          limit(codeLimit, req)
          const created = await store.createHost(user.id, cleanName((await readJson(req)).name) || 'Mi PC')
          await hub.touch(user.id)
          return created
        }
        const host = await mustOwnHost(user, id)
        if (sub !== 'invites') break
        const code = await store.createInvite(host.id)
        await hub.touch(user.id)
        return { code }
      }

      case 'DELETE invites': {
        const user = await mustUser(req)
        if (await store.deleteInvite(id, user.id)) await hub.touch(user.id)
        return {}
      }
      case 'GET invites': {
        limit(codeLimit, req)
        const host = await store.inviteHost(id)
        if (!host) throw new HttpError(404, 'La invitación venció o fue anulada.')
        const user = await currentUser(req)
        return { hostName: host.name, sharing: hub.isSharing(host.id), me: user?.name }
      }
      case 'POST invites': {
        limit(codeLimit, req)
        const host = await store.inviteHost(id)
        if (!host) throw new HttpError(404, 'La invitación venció o fue anulada.')
        const user = await currentUser(req)
        if (user) {
          userGrants.set(user.id, (userGrants.get(user.id) ?? new Set()).add(host.id))
          return { hostId: host.id }
        }
        const name = cleanName((await readJson(req)).name, 24)
        if (!name) throw new HttpError(400, 'Escribe tu nombre.')
        for (const [k, g] of guests) if (g.expires < Date.now()) guests.delete(k)
        const token = newToken()
        guests.set(hashToken(token), {
          who: { key: `guest:${newId()}`, name }, grants: new Set([host.id]), expires: Date.now() + GUEST_HOURS * 3600_000,
        })
        setCookie(req, res, 'jj_guest', token, GUEST_HOURS * 3600)
        return { hostId: host.id }
      }
    }
    throw new HttpError(404, 'No existe.')
  }

  async function serveStatic(res: ServerResponse, pathname: string) {
    if (!config.webDir) throw new HttpError(404, 'La interfaz no está compilada.')
    let file = normalize(join(config.webDir, pathname))
    const inside = file.startsWith(config.webDir + sep)
    if (!inside || !(await stat(file).then((s) => s.isFile(), () => false))) file = join(config.webDir, 'index.html')
    res.setHeader('content-type', MIME[extname(file)] ?? 'application/octet-stream')
    res.setHeader('cache-control', pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
    createReadStream(file).on('error', () => res.destroy()).pipe(res)
  }

  const server = createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('referrer-policy', 'same-origin')
    res.setHeader('content-security-policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'")
    try {
      const { pathname } = new URL(req.url ?? '/', 'http://x')
      if (pathname.startsWith('/api/')) {
        const body = await api(req, res, pathname.slice(5).split('/').map(decodeURIComponent))
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(body))
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        await serveStatic(res, decodeURIComponent(pathname))
      } else throw new HttpError(405, 'Método no permitido.')
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof URIError ? 400 : 500
      if (status === 500) console.error(e)
      if (res.headersSent) return void res.destroy()
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: status === 500 ? 'Error interno del servidor.' : (e as Error).message }))
    }
  })

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  const alive = new WeakSet<object>()
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.delete(ws)) ws.terminate()
      else ws.ping()
    }
  }, 20_000)

  server.on('upgrade', async (req, socket, head) => {
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
    socket.on('error', () => socket.destroy())
    try {
      const { pathname } = new URL(req.url ?? '/', 'http://x')
      let attach: (ws: import('ws').WebSocket) => void
      if (pathname === '/ws/host') {
        // Un navegador no puede enviar Authorization al abrir un WebSocket: usa el subprotocolo.
        const viaProtocol = req.headers['sec-websocket-protocol']?.match(/^joyjoy, ?([\w-]+)$/)?.[1]
        const row = await store.hostByToken(req.headers.authorization?.replace(/^Bearer /, '') ?? viaProtocol ?? '')
        if (!row) return refuse('401 Unauthorized')
        attach = (ws) => hub.addHost(ws, row)
      } else if (pathname === '/ws') {
        if (!req.headers.origin || !sameOrigin(req)) return refuse('403 Forbidden')
        const user = await currentUser(req)
        const guest = guests.get(hashToken(cookies(req).jj_guest ?? ''))
        if (user) {
          const grants = userGrants.get(user.id) ?? new Set<string>()
          userGrants.set(user.id, grants)
          attach = (ws) => hub.addClient(ws, { key: `user:${user.id}`, name: user.name, userId: user.id }, grants)
        } else if (guest && guest.expires > Date.now()) attach = (ws) => hub.addClient(ws, guest.who, guest.grants)
        else return refuse('401 Unauthorized')
      } else return refuse('404 Not Found')

      wss.handleUpgrade(req, socket, head, (ws) => {
        alive.add(ws)
        ws.on('pong', () => alive.add(ws))
        ws.on('error', () => ws.terminate())
        attach(ws)
      })
    } catch (e) {
      console.error(e)
      refuse('500 Internal Server Error')
    }
  })

  return {
    server,
    async close() {
      hub.close()
      clearInterval(heartbeat)
      for (const ws of wss.clients) ws.terminate()
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
      await db.close()
    },
  }
}
