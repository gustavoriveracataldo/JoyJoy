import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { WebSocket } from 'ws'
import { createApp } from '../src/app.ts'
import { openDb } from '../src/db.ts'
import { iceServers, RateLimiter } from '../src/security.ts'
import { cleanCombo, cleanName, cleanPerms, cleanSettings, DEFAULT_SETTINGS } from '../src/types.ts'

let base = ''
let app: ReturnType<typeof createApp>

before(async () => {
  app = createApp(await openDb({ url: process.env.TEST_DATABASE_URL }), {
    port: 0, stunUrls: ['stun:x'], turnUrls: ['turn:x'], turnSecret: 's', trustProxy: false, registrationOpen: true,
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
})
after(() => app.close())

class Person {
  cookie = ''
  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}/api/${path}`, {
      method, headers: { 'content-type': 'application/json', cookie: this.cookie, ...headers }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    })
    for (const c of res.headers.getSetCookie()) this.cookie = c.split(';')[0]!
    return { status: res.status, body: (await res.json()) as any }
  }
  ws() {
    return new Sock(new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie: this.cookie, origin: base } }))
  }
}
/** WebSocket con cola: `next(t)` espera el primer mensaje de ese tipo que cumpla la condición. */
class Sock {
  log: any[] = []
  waiters: (() => void)[] = []
  ws: WebSocket
  constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (d) => {
      this.log.push(JSON.parse(String(d)))
      this.waiters.splice(0).forEach((w) => w())
    })
  }
  open() {
    return new Promise<this>((ok, fail) => this.ws.once('open', () => ok(this)).once('error', fail))
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m))
  }
  async next(t: string, cond: (m: any) => boolean = () => true): Promise<any> {
    const end = Date.now() + 3000
    for (;;) {
      const i = this.log.findIndex((m) => m.t === t && cond(m))
      if (i >= 0) return this.log.splice(i, 1)[0]
      if (Date.now() > end) throw new Error(`no llegó "${t}"; pendientes: ${JSON.stringify(this.log)}`)
      await new Promise<void>((r) => { this.waiters.push(r); setTimeout(r, 200) })
    }
  }
}
async function person(username: string) {
  const p = new Person()
  assert.equal((await p.call('POST', 'register', { username, password: 'contraseña-larga', name: username.toUpperCase() })).status, 200)
  return p
}
async function pairedHost(owner: Person) {
  const anon = new Person()
  const { code, secret } = (await anon.call('POST', 'pair/start', { name: 'Bazzite' })).body
  assert.equal((await anon.call('POST', 'pair/poll', { secret })).body.pending, true)
  assert.equal((await owner.call('POST', 'pair/approve', { code })).status, 200)
  const { token } = (await anon.call('POST', 'pair/poll', { secret })).body
  const sock = await new Sock(new WebSocket(`${base.replace('http', 'ws')}/ws/host`, { headers: { authorization: `Bearer ${token}` } })).open()
  await sock.next('welcome')
  const id = (await owner.call('GET', 'state')).body.state.hosts[0].id as string
  return { sock, id }
}

test('cuentas: registro, sesión y errores', async () => {
  const p = await person('ana')
  assert.equal((await p.call('GET', 'state')).body.state.me.name, 'ANA')
  assert.equal((await new Person().call('POST', 'register', { username: 'ana', password: 'otra-contraseña' })).status, 409)
  assert.equal((await new Person().call('POST', 'login', { username: 'ana', password: 'mala-contraseña' })).status, 401)
  assert.equal((await new Person().call('POST', 'login', { username: 'ana', password: 'contraseña-larga' })).status, 200)
  await p.call('POST', 'logout')
  assert.equal((await p.call('GET', 'state')).body.state, null)
})

test('rechaza peticiones y WebSockets de otro origen', async () => {
  const p = await person('origen')
  assert.equal((await p.call('POST', 'friends', { username: 'x' }, { origin: 'https://malo.example' })).status, 403)
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { headers: { cookie: p.cookie, origin: 'https://malo.example' } })
  await assert.rejects(new Sock(ws).open(), /403/)
})

test('flujo completo: amigos, solicitud, aprobación, señalización, reconexión y expulsión', async () => {
  const gus = await person('gus')
  const carlos = await person('carlos')
  await gus.call('POST', 'friends', { username: 'carlos' })
  const incoming = (await carlos.call('GET', 'state')).body.state.requests[0]
  assert.equal(incoming.incoming, true)
  await carlos.call('POST', `friends/${incoming.id}/accept`)

  const { sock: host, id: hostId } = await pairedHost(gus)
  const owner = await gus.ws().open()
  const guest = await carlos.ws().open()

  guest.send({ t: 'join', hostId })
  assert.equal((await guest.next('ended')).reason, 'not-sharing')

  owner.send({ t: 'share', hostId, on: true })
  await host.next('share.start')
  host.send({ t: 'hello', platform: 'windows' })
  host.send({ t: 'share', state: 'on', video: '1920×1080' })
  await guest.next('state', (m) => m.state.friends[0]?.hosts.length === 1)

  guest.send({ t: 'join', hostId, codecs: ['av1', 'h264', 'otro'] })
  await guest.next('pending')
  const { peerId, name } = await host.next('peer.request')
  assert.equal(name, 'CARLOS')

  // Nadie más que el dueño puede aprobar, ni siquiera quien pide entrar.
  guest.send({ t: 'decide', hostId, peerId, accept: true })
  guest.send({ t: 'signal', data: 'antes de tiempo' })
  owner.send({ t: 'decide', hostId, peerId, accept: true, perms: { audio: true, gamepad: true, keyboard: false, mouse: false } })
  const accepted = await host.next('peer.accept')
  assert.deepEqual(accepted.perms, { audio: true, gamepad: true, keyboard: false, mouse: false })
  assert.equal(accepted.iceServers.length, 2)
  assert.ok(!host.log.some((m) => m.t === 'signal'), 'no se reenvía señalización antes de aprobar')
  await guest.next('accepted')

  host.send({ t: 'signal', peerId, data: { sdp: 'oferta' } })
  assert.deepEqual((await guest.next('signal')).data, { sdp: 'oferta' })
  guest.send({ t: 'signal', data: { sdp: 'respuesta' } })
  assert.deepEqual((await host.next('signal')).data, { sdp: 'respuesta' })
  host.send({ t: 'peer.state', peerId, state: 'connected', slots: [2] })
  await owner.next('state', (m) => m.state.hosts[0].peers[0]?.slots[0] === 2)

  // Qué formatos entiende cada lado, y la pantalla para cambiar de puesto, que solo abre quien es dueño.
  assert.deepEqual(accepted.codecs, ['h264', 'av1'])
  host.send({ t: 'codecs', codecs: ['h264', 'h265', 'otro'] })
  host.send({ t: 'seats', seats: [1, 99, 'x'] })
  await owner.next('state', (m) => m.state.hosts[0].codecs.join() === 'h264,h265' && m.state.hosts[0].seats.join() === '1')
  guest.send({ t: 'table', hostId, open: true })
  owner.send({ t: 'table', hostId })
  assert.deepEqual(await host.next('table'), { t: 'table' })

  owner.send({ t: 'perms', hostId, peerId, perms: { keyboard: true } })
  assert.equal((await host.next('peer.perms')).perms.keyboard, true)

  // Si se corta, vuelve a entrar sin pedir permiso otra vez y con los mismos permisos.
  guest.ws.terminate()
  await host.next('peer.close', (m) => m.peerId === peerId)
  const again = await carlos.ws().open()
  again.send({ t: 'join', hostId })
  const re = await host.next('peer.accept')
  assert.equal(re.identity, accepted.identity)
  assert.equal(re.perms.keyboard, true)

  owner.send({ t: 'kick', hostId, peerId: re.peerId })
  assert.equal((await again.next('ended')).reason, 'kicked')
  again.send({ t: 'join', hostId })
  await again.next('pending')
  for (const s of [host, owner, again]) s.ws.terminate()
})

test('invitación: entra sin cuenta, solo a ese host; anulada deja de servir', async () => {
  const eva = await person('eva')
  const { sock: host, id: hostId } = await pairedHost(eva)
  const other = await pairedHost(await person('otra'))
  for (const h of [host, other.sock]) h.send({ t: 'share', state: 'on' })
  const { code } = (await eva.call('POST', `hosts/${hostId}/invites`)).body

  const anon = new Person()
  await assert.rejects(anon.ws().open(), /401/)
  assert.equal((await anon.call('POST', `invites/${code}`, { name: '' })).status, 400)
  assert.equal((await anon.call('POST', `invites/${code}`, { name: 'Pedro' })).body.hostId, hostId)
  const ws = await anon.ws().open()
  ws.send({ t: 'join', hostId: other.id })
  assert.equal((await ws.next('ended')).reason, 'offline')
  ws.send({ t: 'join', hostId })
  assert.equal((await host.next('peer.request')).name, 'Pedro')

  await eva.call('DELETE', `invites/${code}`)
  assert.equal((await new Person().call('POST', `invites/${code}`, { name: 'Tarde' })).status, 404)
  for (const s of [host, other.sock, ws]) s.ws.terminate()
})

test('dos PC en ambos sentidos: cada amigo ve y puede pedir el del otro', async () => {
  const a = await person('ida')
  const b = await person('vuelta')
  await a.call('POST', 'friends', { username: 'vuelta' })
  await b.call('POST', 'friends', { username: 'ida' }) // solicitudes cruzadas: quedan como amigos
  const socks: Sock[] = []
  for (const [owner, other, platform] of [[a, b, 'linux'], [b, a, 'windows']] as const) {
    const { id, token } = (await owner.call('POST', 'hosts', { name: `PC ${platform}` })).body
    const host = await new Sock(new WebSocket(`${base.replace('http', 'ws')}/ws/host`, ['joyjoy', token])).open()
    await host.next('welcome')
    host.send({ t: 'hello', platform })
    host.send({ t: 'share', state: 'on' })
    const guest = await other.ws().open()
    const seen = await guest.next('state', (m) => m.state.friends[0]?.hosts[0]?.platform === platform)
    assert.equal(seen.state.friends[0].hosts[0].id, id)
    guest.send({ t: 'join', hostId: id })
    await host.next('peer.request')
    socks.push(host, guest)
  }
  for (const s of socks) s.ws.terminate()
})

test('un corte del host con el servidor no obliga a aprobar de nuevo', async () => {
  const owner = await person('corte')
  const { id, token } = (await owner.call('POST', 'hosts', { name: 'PC' })).body
  const connect = async () => {
    const s = await new Sock(new WebSocket(`${base.replace('http', 'ws')}/ws/host`, ['joyjoy', token])).open()
    s.send({ t: 'share', state: 'on' })
    return s
  }
  let host = await connect()
  const { code } = (await owner.call('POST', `hosts/${id}/invites`)).body
  const guest = new Person()
  await guest.call('POST', `invites/${code}`, { name: 'Ana' })
  const ws = await guest.ws().open()
  await new Promise((r) => setTimeout(r, 50))
  ws.send({ t: 'join', hostId: id })
  host.send({ t: 'decide', peerId: (await host.next('peer.request')).peerId, accept: true })
  await ws.next('accepted')
  host.ws.terminate()
  assert.equal((await ws.next('ended')).reason, 'lost')
  host = await connect()
  await new Promise((r) => setTimeout(r, 50))
  ws.send({ t: 'join', hostId: id })
  await ws.next('accepted')
  // Dejar de compartir sí borra las aprobaciones.
  host.send({ t: 'share', state: 'off' })
  assert.equal((await ws.next('ended')).reason, 'stopped')
  host.send({ t: 'share', state: 'on' })
  await new Promise((r) => setTimeout(r, 50))
  ws.send({ t: 'join', hostId: id })
  await ws.next('pending')
  for (const s of [host, ws]) s.ws.terminate()
})

test('acceso por amigo: se elige antes, rige en vivo y sacar vuelve a exigir aprobación', async () => {
  const owner = await person('duena')
  const guest = await person('invitado')
  const { id, token } = (await owner.call('POST', 'hosts', { name: 'PC' })).body
  const guestId = (await guest.call('GET', 'state')).body.state.me.id
  const access = (perms: object, auto: boolean) => owner.call('PUT', `friends/${guestId}/access`, { perms, auto })
  assert.equal((await access({ keyboard: true }, true)).status, 404, 'solo entre amigos')
  await owner.call('POST', 'friends', { username: 'invitado' })
  await guest.call('POST', 'friends', { username: 'duena' })

  const host = await new Sock(new WebSocket(`${base.replace('http', 'ws')}/ws/host`, ['joyjoy', token])).open()
  host.send({ t: 'share', state: 'on' })
  const ws = await guest.ws().open()
  const settle = () => new Promise((r) => setTimeout(r, 60))
  await settle()

  // Sin entrada automática pregunta, y la notificación del host ofrece justo lo elegido.
  await access({ audio: true, gamepad: false, keyboard: true, mouse: false }, false)
  ws.send({ t: 'join', hostId: id })
  const asked = await host.next('peer.request')
  assert.deepEqual(asked.perms, { audio: true, gamepad: false, keyboard: true, mouse: false })
  host.send({ t: 'decide', peerId: asked.peerId, accept: true })
  assert.deepEqual((await host.next('peer.accept')).perms, asked.perms)

  // Quitar un permiso rige sobre la sesión abierta.
  await access({ audio: true, gamepad: true, keyboard: false, mouse: false }, true)
  assert.equal((await host.next('peer.perms')).perms.keyboard, false)
  assert.equal((await ws.next('perms')).perms.gamepad, true)

  // Con entrada automática no pregunta; al sacarlo, vuelve a preguntar y conserva sus permisos.
  ws.send({ t: 'leave' })
  ws.send({ t: 'join', hostId: id })
  const { peerId } = await host.next('peer.accept')
  const mine = await owner.ws().open()
  mine.send({ t: 'kick', hostId: id, peerId })
  assert.equal((await ws.next('ended')).reason, 'kicked')
  ws.send({ t: 'join', hostId: id })
  assert.equal((await host.next('peer.request')).perms.gamepad, true)
  const seen = (await owner.call('GET', 'state')).body.state.friends[0].access
  assert.deepEqual(seen, { perms: { audio: true, gamepad: true, keyboard: false, mouse: false }, auto: false })
  assert.equal((await guest.call('GET', 'state')).body.state.friends[0].access.auto, false, 'cada quien ve solo lo que él permite')
  for (const s of [host, ws, mine]) s.ws.terminate()
})

test('conserva la confianza guardada por la versión anterior', async () => {
  const db = await openDb({ url: process.env.TEST_DATABASE_URL })
  if (process.env.TEST_DATABASE_URL) return db.close() // se prueba con una base vacía propia
  const dir = mkdtempSync(join(tmpdir(), 'jj-'))
  const old = await openDb({ dir })
  await old.query("insert into users (id, username, display_name, pass_hash) values ('a', 'a', 'A', ''), ('b', 'b', 'B', '')")
  await old.query("insert into hosts (id, user_id, name, token_hash) values ('h', 'a', 'PC', 'x')")
  await old.query('create table trusted (host_id text, user_id text, perms jsonb)')
  await old.query(`insert into trusted values ('h', 'b', '{"audio":true,"gamepad":true,"keyboard":true,"mouse":false}')`)
  await old.close()
  const now = await openDb({ dir })
  const rows = await now.query('select owner_id, friend_id, auto, perms from friend_access')
  assert.deepEqual(rows, [{ owner_id: 'a', friend_id: 'b', auto: true, perms: { audio: true, gamepad: true, keyboard: true, mouse: false } }])
  await now.close()
  await db.close()
  rmSync(dir, { recursive: true })
})

test('desconocidos no pueden entrar ni administrar hosts ajenos', async () => {
  const luz = await person('luz')
  const mal = await person('mal')
  const { sock: host, id: hostId } = await pairedHost(luz)
  host.send({ t: 'share', state: 'on' })
  const ws = await mal.ws().open()
  ws.send({ t: 'join', hostId })
  assert.equal((await ws.next('ended')).reason, 'offline')
  ws.send({ t: 'share', hostId, on: false })
  assert.equal((await mal.call('PATCH', `hosts/${hostId}`, { name: 'hackeado' })).status, 404)
  assert.equal((await mal.call('DELETE', `hosts/${hostId}`)).status, 404)
  assert.equal((await mal.call('POST', `hosts/${hostId}/invites`)).status, 404)
  assert.ok(!host.log.some((m) => m.t === 'share.stop'))
  for (const s of [host, ws]) s.ws.terminate()
})

test('utilidades: TURN temporal, límites y limpieza de datos', () => {
  const [, turn] = iceServers({ stunUrls: ['stun:x'], turnUrls: ['turn:x'], turnSecret: 's' }, 'p', 0)
  assert.equal(turn!.username, '43200:p')
  assert.ok(turn!.credential)
  const l = new RateLimiter(2, 1000)
  assert.deepEqual([l.allow('a', 0), l.allow('a', 1), l.allow('a', 2), l.allow('b', 2), l.allow('a', 1001)], [true, true, false, true, true])
  assert.deepEqual(cleanSettings({ fps: 9999, maxKbps: 'x', codec: 'vp8', combo: 1, ownPad: 1 }), { ...DEFAULT_SETTINGS, fps: 144 })
  assert.deepEqual(cleanSettings({ codec: 'av1', combo: 3 << 10, ownPad: false }), { ...DEFAULT_SETTINGS, codec: 'av1', combo: 3 << 10, ownPad: false })
  assert.deepEqual([3, 1 << 16 | 1 << 17, 2, 0, -1, 1.5, 1 << 20, 'x'].map(cleanCombo), [3, 3 << 16, 0, 0, 0, 0, 0, 0])
  assert.equal(cleanPerms({ keyboard: 'sí' }).keyboard, false)
  assert.equal(cleanName('  a\u0000\u202eb  '), 'ab')
})
