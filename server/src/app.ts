// La API y las conexiones, sin saber dónde corren: node.ts las atiende en un PC y worker.ts en Cloudflare.
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import { type Handlers, Hub, type Socket } from './hub.ts'
import { createIce } from './ice.ts'
import { hashToken, newId, newToken, pairingCode, RateLimiter } from './security.ts'
import { Store, type User } from './store.ts'
import { type Access, cleanName, cleanPerms, cleanSettings, type Identity } from './types.ts'

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

interface Guest { who: Identity; grants: Set<string>; expires: number }
interface Pairing { code: string; name: string; expires: number; token?: string }

const GUEST_HOURS = 24
const PAIR_MINUTES = 10

/** Van en todas las respuestas, también en los archivos de la interfaz. */
export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  // Cloudflare: hacia allí se mide la velocidad de subida (web/src/lib/speed.ts).
  'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss: https://speed.cloudflare.com; frame-ancestors 'none'",
}
export const cacheFor = (pathname: string) => (pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')

/** Una petición: `reply` son las cabeceras de la respuesta. */
interface Call { req: Request; url: URL; ip: string; reply: Headers }

const cookies = (req: Request): Record<string, string> => Object.fromEntries((req.headers.get('cookie') ?? '').split(';').map((c) => {
  const i = c.indexOf('=')
  return [c.slice(0, i).trim(), c.slice(i + 1).trim()]
}))

async function readJson({ req }: Call): Promise<Record<string, unknown>> {
  if (!req.headers.get('content-type')?.startsWith('application/json')) throw new HttpError(415, 'Se esperaba JSON.')
  let size = 0
  const chunks: Uint8Array[] = []
  for await (const chunk of (req.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > 16_384) throw new HttpError(413, 'La petición es demasiado grande.')
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (body && typeof body === 'object' && !Array.isArray(body)) return body
  } catch { /* cae al error de abajo */ }
  throw new HttpError(400, 'JSON inválido.')
}

/** Bloquea que otra página web use la sesión de quien la visita. */
function sameOrigin({ req, url }: Call) {
  const origin = req.headers.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === url.host
  } catch {
    return false
  }
}

export function createApp(db: Db, config: Config) {
  const store = new Store(db)
  const hub = new Hub(store, createIce(config))
  const guests = new Map<string, Guest>()
  const userGrants = new Map<string, Set<string>>()
  const pairings = new Map<string, Pairing>()
  const authLimit = new RateLimiter(20, 10 * 60_000)
  const codeLimit = new RateLimiter(60, 10 * 60_000)
  const pollLimit = new RateLimiter(600, 10 * 60_000)

  const setCookie = ({ url, reply }: Call, name: string, value: string, maxAge: number) =>
    reply.append('set-cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`)
  const signIn = async (call: Call, userId: string) => setCookie(call, 'jj_session', await store.createSession(userId), 30 * 86400)

  const currentUser = async (req: Request): Promise<User | null> => {
    const token = cookies(req).jj_session
    return token ? store.userBySession(token) : null
  }
  const mustUser = async ({ req }: Call): Promise<User> => {
    const user = await currentUser(req)
    if (!user) throw new HttpError(401, 'Inicia sesión para continuar.')
    return user
  }
  const mustOwnHost = async (user: User, id: string) => {
    const host = await store.host(id)
    if (!host || host.userId !== user.id) throw new HttpError(404, 'Ese PC no existe.')
    return host
  }
  const limit = (l: RateLimiter, { ip }: Call) => {
    if (!l.allow(ip)) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.')
  }

  /** Devuelve lo que se responde como JSON. */
  async function api(call: Call, path: string[]): Promise<unknown> {
    const { req } = call
    const route = `${req.method} ${path[0] ?? ''}`
    const [, id = '', sub = ''] = path
    if (req.method !== 'GET' && !sameOrigin(call)) throw new HttpError(403, 'Origen no permitido.')

    switch (route) {
      case 'POST register': {
        limit(authLimit, call)
        if (!config.registrationOpen) throw new HttpError(403, 'El registro está cerrado en este servidor.')
        const body = await readJson(call)
        const username = String(body.username ?? '').trim().toLowerCase()
        const password = String(body.password ?? '')
        if (!/^[a-z0-9_.-]{3,24}$/.test(username)) throw new HttpError(400, 'El usuario debe tener de 3 a 24 letras, números, puntos o guiones.')
        if (password.length < 8 || password.length > 200) throw new HttpError(400, 'La contraseña debe tener al menos 8 caracteres.')
        const user = await store.createUser(username, cleanName(body.name) || username, password)
        if (!user) throw new HttpError(409, 'Ese nombre de usuario ya está ocupado.')
        await signIn(call, user.id)
        return { me: user }
      }
      case 'POST login': {
        limit(authLimit, call)
        const body = await readJson(call)
        const user = await store.login(String(body.username ?? '').trim().toLowerCase(), String(body.password ?? '').slice(0, 200))
        if (!user) throw new HttpError(401, 'Usuario o contraseña incorrectos.')
        await signIn(call, user.id)
        return { me: user }
      }
      case 'POST logout': {
        const token = cookies(req).jj_session
        if (token) await store.deleteSession(token)
        setCookie(call, 'jj_session', '', 0)
        return {}
      }
      case 'GET state': {
        const user = await currentUser(req)
        const token = cookies(req).jj_session
        // Quien usa JoyJoy no tiene que volver a entrar cada mes: su PC debe seguir disponible.
        if (user && token && (await store.renewSession(token))) setCookie(call, 'jj_session', token, 30 * 86400)
        return { state: user ? await hub.state(user.id) : null }
      }

      case 'POST friends': {
        const user = await mustUser(call)
        if (sub === 'accept') {
          if (!(await store.acceptFriend(user.id, id))) throw new HttpError(404, 'Esa solicitud ya no existe.')
          await Promise.all([hub.touch(user.id), hub.touch(id)])
          return {}
        }
        limit(codeLimit, call)
        const { otherId, error } = await store.requestFriend(user.id, String((await readJson(call)).username ?? '').trim().toLowerCase())
        if (!otherId) throw new HttpError(404, error ?? 'No se pudo agregar.')
        await Promise.all([hub.touch(user.id), hub.touch(otherId)])
        return {}
      }
      case 'PUT friends': {
        const user = await mustUser(call)
        if (sub !== 'access' || !(await store.areFriends(user.id, id))) throw new HttpError(404, 'Esa persona no está entre tus amigos.')
        const body = await readJson(call)
        const access: Access = { perms: cleanPerms(body.perms), auto: body.auto === true }
        await store.setAccess(user.id, id, access)
        await hub.accessChanged(user.id, id, access)
        return {}
      }
      case 'DELETE friends': {
        const user = await mustUser(call)
        await store.removeFriend(user.id, id)
        await hub.unfriended(user.id, id)
        return {}
      }

      // Vinculación de un PC: el host pide un código, su dueño lo aprueba desde la interfaz.
      case 'POST pair': {
        if (id === 'poll') {
          limit(pollLimit, call)
          const key = hashToken(String((await readJson(call)).secret ?? ''))
          const p = pairings.get(key)
          if (!p || p.expires < Date.now()) throw new HttpError(410, 'El código venció.')
          if (!p.token) return { pending: true }
          pairings.delete(key)
          return { token: p.token }
        }
        limit(codeLimit, call)
        const body = await readJson(call)
        for (const [k, p] of pairings) if (p.expires < Date.now()) pairings.delete(k)
        if (id === 'start') {
          if (pairings.size > 1000) throw new HttpError(503, 'Intenta de nuevo en unos minutos.')
          const secret = newToken()
          const code = pairingCode()
          pairings.set(hashToken(secret), { code, name: cleanName(body.name) || 'Mi PC', expires: Date.now() + PAIR_MINUTES * 60_000 })
          return { secret, code }
        }
        const user = await mustUser(call)
        const code = String(body.code ?? '').trim().toUpperCase()
        const p = [...pairings.values()].find((x) => x.code === code && !x.token)
        if (!p) throw new HttpError(404, 'Código incorrecto o vencido.')
        if (id === 'check') return { name: p.name }
        p.token = (await store.createHost(user.id, p.name)).token
        await hub.touch(user.id)
        return { name: p.name }
      }

      case 'PATCH hosts': {
        const user = await mustUser(call)
        const host = await mustOwnHost(user, id)
        const body = await readJson(call)
        const next = { ...host, name: cleanName(body.name) || host.name, settings: cleanSettings(body.settings, host.settings) }
        await store.updateHost(host.id, next.name, next.settings)
        await hub.hostChanged(next)
        return {}
      }
      case 'DELETE hosts': {
        const user = await mustUser(call)
        const host = await mustOwnHost(user, id)
        await store.deleteHost(host.id)
        await hub.hostDeleted(host)
        return {}
      }
      case 'POST hosts': {
        const user = await mustUser(call)
        if (!id) {
          // La app registra el PC donde se inició sesión.
          limit(codeLimit, call)
          const created = await store.createHost(user.id, cleanName((await readJson(call)).name) || 'Mi PC')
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
        const user = await mustUser(call)
        if (await store.deleteInvite(id, user.id)) await hub.touch(user.id)
        return {}
      }
      case 'GET invites': {
        limit(codeLimit, call)
        const host = await store.inviteHost(id)
        if (!host) throw new HttpError(404, 'La invitación venció o fue anulada.')
        const user = await currentUser(req)
        return { hostName: host.name, sharing: hub.isSharing(host.id), me: user?.name }
      }
      case 'POST invites': {
        limit(codeLimit, call)
        const host = await store.inviteHost(id)
        if (!host) throw new HttpError(404, 'La invitación venció o fue anulada.')
        const user = await currentUser(req)
        if (user) {
          userGrants.set(user.id, (userGrants.get(user.id) ?? new Set()).add(host.id))
          return { hostId: host.id }
        }
        const name = cleanName((await readJson(call)).name, 24)
        if (!name) throw new HttpError(400, 'Escribe tu nombre.')
        for (const [k, g] of guests) if (g.expires < Date.now()) guests.delete(k)
        const token = newToken()
        guests.set(hashToken(token), {
          who: { key: `guest:${newId()}`, name }, grants: new Set([host.id]), expires: Date.now() + GUEST_HOURS * 3600_000,
        })
        setCookie(call, 'jj_guest', token, GUEST_HOURS * 3600)
        return { hostId: host.id }
      }
    }
    throw new HttpError(404, 'No existe.')
  }

  /** Quién abre un WebSocket: devuelve cómo atenderlo, o la respuesta que lo rechaza. */
  async function upgrade(req: Request): Promise<Response | ((ws: Socket) => Handlers)> {
    const refuse = (status: number) => new Response(null, { status })
    const url = new URL(req.url)
    if (url.pathname === '/ws/host') {
      // Un navegador no puede enviar Authorization al abrir un WebSocket: usa el subprotocolo.
      const viaProtocol = req.headers.get('sec-websocket-protocol')?.match(/^joyjoy, ?([\w-]+)$/)?.[1]
      const row = await store.hostByToken(req.headers.get('authorization')?.replace(/^Bearer /, '') ?? viaProtocol ?? '')
      return row ? (ws) => hub.addHost(ws, row) : refuse(401)
    }
    if (url.pathname !== '/ws') return refuse(404)
    if (!req.headers.get('origin') || !sameOrigin({ req, url, ip: '', reply: new Headers() })) return refuse(403)
    const user = await currentUser(req)
    if (user) {
      const grants = userGrants.get(user.id) ?? new Set<string>()
      userGrants.set(user.id, grants)
      return (ws) => hub.addClient(ws, { key: `user:${user.id}`, name: user.name, userId: user.id }, grants)
    }
    const guest = guests.get(hashToken(cookies(req).jj_guest ?? ''))
    return guest && guest.expires > Date.now() ? (ws) => hub.addClient(ws, guest.who, guest.grants) : refuse(401)
  }

  return {
    /** Atiende `/api/…`. `ip` es de quien pregunta, para limitar los intentos. */
    async fetch(req: Request, ip: string): Promise<Response> {
      const url = new URL(req.url)
      const reply = new Headers({ ...SECURITY_HEADERS, 'cache-control': 'no-store' })
      const json = (body: unknown, status = 200) => {
        reply.set('content-type', 'application/json')
        return new Response(JSON.stringify(body), { status, headers: reply })
      }
      try {
        return json(await api({ req, url, ip, reply }, url.pathname.slice(5).split('/').map(decodeURIComponent)))
      } catch (e) {
        const status = e instanceof HttpError ? e.status : e instanceof URIError ? 400 : 500
        if (status === 500) console.error(e)
        return json({ error: status === 500 ? 'Error interno del servidor.' : (e as Error).message }, status)
      }
    },
    upgrade,
    close() {
      hub.close()
    },
  }
}
export type App = ReturnType<typeof createApp>
