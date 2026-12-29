// Coordinación en tiempo real entre navegadores y hosts. El video nunca pasa por aquí:
// solo presencia, aprobaciones y el intercambio SDP/ICE que abre la conexión P2P.
import type { WebSocket } from 'ws'
import { iceServers, newId } from './security.ts'
import type { HostRow, Store } from './store.ts'
import {
  cleanCodecs, cleanName, cleanPerms, DEFAULT_ACCESS, FULL_PERMS, PLATFORMS,
  type Access, type Codec, type Config, type FriendView, type HostView, type Identity, type Perms, type Platform, type ShareState, type StateView,
} from './types.ts'

interface Client { ws: WebSocket; who: Identity; grants: Set<string>; peer?: Peer; codecs: Codec[] }
interface Host {
  ws: WebSocket; row: HostRow; share: ShareState; platform?: Platform; padProblem?: string; error?: string; video?: string
  codecs: Codec[]; seats: number[]
  peers: Map<string, Peer>
  /** Quien ya fue aceptado puede reconectar sin volver a preguntar, hasta que se deja de compartir. */
  approved: Map<string, Perms>
}
interface Peer { id: string; host: Host; client: Client; status: 'pending' | 'connecting' | 'connected'; perms: Perms; slots: number[] }

type Msg = Record<string, unknown> & { t: string }
const MAX_PEERS = 12
const cleanSeats = (v: unknown) => (Array.isArray(v) ? v.filter((n) => Number.isInteger(n) && n >= 1 && n <= 8).slice(0, 8) as number[] : [])

const send = (ws: WebSocket, msg: Msg) => {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg))
}

function parse(raw: unknown): Msg | null {
  try {
    const m = JSON.parse(String(raw))
    return m && typeof m === 'object' && typeof m.t === 'string' ? m : null
  } catch {
    return null
  }
}

export class Hub {
  #store: Store
  #config: Config
  #hosts = new Map<string, Host>()
  #clients = new Map<string, Set<Client>>()
  #approved = new Map<string, Map<string, Perms>>()
  #dirty = new Set<string>()
  #closed = false

  constructor(store: Store, config: Config) {
    this.#store = store
    this.#config = config
  }

  close() {
    this.#closed = true
  }

  isSharing(hostId: string) {
    return this.#hosts.get(hostId)?.share === 'on'
  }

  // ---------------------------------------------------------------- navegadores
  addClient(ws: WebSocket, who: Identity, grants: Set<string>) {
    const client: Client = { ws, who, grants, codecs: [] }
    const set = this.#clients.get(who.key) ?? new Set()
    this.#clients.set(who.key, set.add(client))
    if (who.userId) void this.touch(who.userId)

    // Los mensajes de una conexión se procesan en orden aunque alguno espere a la base de datos.
    let queue = Promise.resolve()
    ws.on('message', (raw) => {
      const msg = parse(raw)
      if (msg) queue = queue.then(() => this.#onClient(client, msg)).catch((e) => console.error('mensaje de cliente:', e))
    })
    ws.on('close', () => {
      this.#dropPeer(client.peer, 'left')
      set.delete(client)
      if (!set.size && this.#clients.get(who.key) === set) this.#clients.delete(who.key)
      if (who.userId) void this.touch(who.userId)
    })
  }

  async #onClient(client: Client, msg: Msg) {
    switch (msg.t) {
      case 'join':
        client.codecs = cleanCodecs(msg.codecs)
        return this.#join(client, String(msg.hostId))
      case 'leave':
        return this.#dropPeer(client.peer, 'left')
      case 'signal': {
        const peer = client.peer
        if (peer && peer.status !== 'pending') send(peer.host.ws, { t: 'signal', peerId: peer.id, data: msg.data })
        return
      }
    }
    // Lo que sigue solo lo puede hacer quien es dueño del host.
    const host = this.#hosts.get(String(msg.hostId))
    if (!host || !client.who.userId || host.row.userId !== client.who.userId) return
    await this.#ownerCommand(host, msg)
  }

  async #ownerCommand(host: Host, msg: Msg) {
    const peer = host.peers.get(String(msg.peerId))
    switch (msg.t) {
      case 'share':
        send(host.ws, { t: msg.on ? 'share.start' : 'share.stop', pick: msg.pick === true })
        return
      case 'table':
        // Pantalla para cambiar de puesto; sin `open`, la abre o la cierra según esté.
        send(host.ws, { t: 'table', ...(typeof msg.open === 'boolean' ? { open: msg.open } : {}) })
        return
      case 'decide':
        if (peer?.status !== 'pending') return
        if (!msg.accept) return this.#dropPeer(peer, 'rejected')
        if (msg.remember && peer.client.who.userId && (await this.#store.areFriends(peer.client.who.userId, host.row.userId))) {
          await this.#store.setAccess(host.row.userId, peer.client.who.userId, { perms: cleanPerms(msg.perms), auto: true })
        }
        return this.#accept(peer, cleanPerms(msg.perms))
      case 'perms':
        // Vale para esta sesión; el acceso permanente se cambia en la lista de amigos.
        if (!peer || peer.status === 'pending') return
        this.#setPerms(peer, cleanPerms(msg.perms, peer.perms))
        return this.touch(host.row.userId)
      case 'kick':
        if (!peer) return
        host.approved.delete(peer.client.who.key)
        if (peer.client.who.userId) await this.#store.requireApproval(host.row.userId, peer.client.who.userId)
        return this.#dropPeer(peer, 'kicked')
    }
  }

  async #join(client: Client, hostId: string) {
    this.#dropPeer(client.peer, 'left')
    const deny = (reason: string) => send(client.ws, { t: 'ended', reason })
    const host = this.#hosts.get(hostId)
    const row = host?.row ?? (await this.#store.host(hostId))
    const { userId, key } = client.who
    const own = !!userId && row?.userId === userId
    const allowed = row && (own || client.grants.has(hostId) || (!!userId && (await this.#store.areFriends(userId, row.userId))))
    // Misma respuesta si no existe o no tiene permiso: no se revela qué hosts hay.
    if (!row || !allowed || !host) return deny('offline')
    const access = (userId && (await this.#store.accessOf(row.userId)).get(userId)) || DEFAULT_ACCESS
    if (host.share !== 'on') return deny('not-sharing')
    if (host.peers.size >= MAX_PEERS) return deny('full')
    if (client.ws.readyState !== client.ws.OPEN) return

    const peer: Peer = { id: newId(), host, client, status: 'pending', perms: access.perms, slots: [] }
    host.peers.set(peer.id, peer)
    client.peer = peer
    const known = own ? FULL_PERMS : (host.approved.get(key) ?? (access.auto ? access.perms : undefined))
    if (known) return this.#accept(peer, known)

    send(client.ws, { t: 'pending', hostName: row.name })
    // El host también se entera, para mostrar una notificación de escritorio encima del juego.
    send(host.ws, { t: 'peer.request', peerId: peer.id, name: client.who.name, perms: peer.perms })
    await this.touch(row.userId)
  }

  #accept(peer: Peer, perms: Perms) {
    const { host, client } = peer
    peer.status = 'connecting'
    peer.perms = perms
    host.approved.set(client.who.key, perms)
    send(client.ws, { t: 'accepted', hostName: host.row.name, perms, iceServers: iceServers(this.#config, peer.id) })
    send(host.ws, {
      t: 'peer.accept', peerId: peer.id, name: client.who.name, identity: client.who.key, perms, codecs: client.codecs,
      iceServers: iceServers(this.#config, `host-${peer.id}`),
    })
    void this.touch(host.row.userId)
  }

  #setPerms(peer: Peer, perms: Perms) {
    peer.perms = perms
    peer.host.approved.set(peer.client.who.key, perms)
    send(peer.host.ws, { t: 'peer.perms', peerId: peer.id, perms })
    send(peer.client.ws, { t: 'perms', perms })
  }

  #dropPeer(peer: Peer | undefined, reason: string) {
    if (!peer || !peer.host.peers.delete(peer.id)) return
    if (peer.client.peer === peer) peer.client.peer = undefined
    send(peer.host.ws, { t: 'peer.close', peerId: peer.id, forget: reason === 'kicked' })
    if (reason !== 'left') send(peer.client.ws, { t: 'ended', reason })
    void this.touch(peer.host.row.userId)
  }

  // ---------------------------------------------------------------- hosts
  addHost(ws: WebSocket, row: HostRow) {
    const previous = this.#hosts.get(row.id)
    if (previous) {
      this.#closeHost(previous, 'lost')
      previous.ws.close(4000, 'reemplazado')
    }
    // Las aprobaciones sobreviven a un corte breve del host con el servidor.
    const approved = this.#approved.get(row.id) ?? new Map<string, Perms>()
    this.#approved.set(row.id, approved)
    const host: Host = { ws, row, share: 'off', codecs: [], seats: [], peers: new Map(), approved }
    this.#hosts.set(row.id, host)
    send(ws, { t: 'welcome', name: row.name, owner: row.owner, settings: row.settings })
    void this.touch(row.userId)

    let queue = Promise.resolve()
    ws.on('message', (raw) => {
      const msg = parse(raw)
      if (msg) queue = queue.then(() => this.#onHost(host, msg)).catch((e) => console.error('mensaje de host:', e))
    })
    ws.on('close', () => {
      if (this.#hosts.get(row.id) !== host) return
      this.#closeHost(host, 'lost')
      this.#hosts.delete(row.id)
      void this.touch(row.userId)
    })
  }

  async #onHost(host: Host, msg: Msg) {
    const peer = host.peers.get(String(msg.peerId))
    switch (msg.t) {
      case 'hello':
        host.platform = PLATFORMS.find((p) => p === msg.platform)
        host.padProblem = cleanName(msg.padProblem, 300) || undefined
        break
      case 'share':
        host.share = msg.state === 'on' || msg.state === 'starting' ? msg.state : 'off'
        host.error = typeof msg.error === 'string' ? cleanName(msg.error, 300) : undefined
        host.video = typeof msg.video === 'string' ? cleanName(msg.video, 80) : undefined
        if (host.share === 'off') {
          host.approved.clear()
          this.#closeHost(host, 'stopped')
        }
        break
      case 'codecs':
        host.codecs = cleanCodecs(msg.codecs)
        break
      case 'seats':
        host.seats = cleanSeats(msg.seats)
        break
      case 'signal':
        if (peer && peer.status !== 'pending') send(peer.client.ws, { t: 'signal', data: msg.data })
        return
      case 'decide':
        if (peer?.status !== 'pending') return
        // Los mismos permisos que mostró la notificación.
        if (msg.accept === true) this.#accept(peer, peer.perms)
        else this.#dropPeer(peer, 'rejected')
        return
      case 'peer.state':
        if (!peer) return
        if (msg.state === 'closed') return this.#dropPeer(peer, 'lost')
        if (msg.state === 'connected') peer.status = 'connected'
        if (Array.isArray(msg.slots)) peer.slots = cleanSeats(msg.slots)
        break
      default:
        return
    }
    await this.touch(host.row.userId)
  }

  #closeHost(host: Host, reason: string) {
    for (const peer of [...host.peers.values()]) this.#dropPeer(peer, reason)
  }

  async hostChanged(row: HostRow) {
    const host = this.#hosts.get(row.id)
    if (host) {
      host.row = row
      send(host.ws, { t: 'settings', settings: row.settings })
    }
    await this.touch(row.userId)
  }
  async hostDeleted(row: HostRow) {
    this.#hosts.get(row.id)?.ws.close(4001, 'desvinculado')
    this.#approved.delete(row.id)
    await this.touch(row.userId)
  }
  /** El dueño cambió el acceso de un amigo: rige de inmediato, también si ya está conectado. */
  async accessChanged(ownerId: string, friendId: string, access: Access) {
    for (const host of this.#hosts.values()) {
      if (host.row.userId !== ownerId) continue
      host.approved.delete(`user:${friendId}`)
      for (const p of host.peers.values()) if (p.client.who.userId === friendId && p.status !== 'pending') this.#setPerms(p, access.perms)
    }
    await this.touch(ownerId)
  }
  /** Al terminar una amistad se cortan también las sesiones abiertas entre ambos. */
  async unfriended(a: string, b: string) {
    for (const host of this.#hosts.values()) {
      const guest = host.row.userId === a ? b : host.row.userId === b ? a : null
      if (!guest) continue
      host.approved.delete(`user:${guest}`)
      for (const p of [...host.peers.values()]) if (p.client.who.userId === guest) this.#dropPeer(p, 'kicked')
    }
    await Promise.all([this.touch(a), this.touch(b)])
  }

  // ---------------------------------------------------------------- estado hacia la interfaz
  /** Marca que algo cambió para esta persona y avisa también a sus amigos. */
  async touch(userId: string) {
    if (this.#closed) return
    try {
      const ids = [userId, ...(await this.#store.friends(userId)).map((f) => f.id)]
      for (const id of ids) {
        if (this.#dirty.has(id) || !this.#clients.has(`user:${id}`)) continue
        this.#dirty.add(id)
        setTimeout(() => void this.#push(id), 30)
      }
    } catch (e) {
      console.error('no se pudo actualizar el estado:', e)
    }
  }
  async #push(userId: string) {
    this.#dirty.delete(userId)
    const set = this.#clients.get(`user:${userId}`)
    const first = set?.values().next().value
    if (!set || !first) return
    try {
      const state = await this.state(userId)
      if (state) for (const c of set) send(c.ws, { t: 'state', state })
    } catch (e) {
      console.error('no se pudo enviar el estado:', e)
    }
  }

  async state(userId: string): Promise<StateView | null> {
    const [me] = await this.#store.db.query<{ id: string; username: string; display_name: string }>('select * from users where id = $1', [userId])
    if (!me) return null
    const [rows, friends, requests, access] = await Promise.all([
      this.#store.hostsOf(userId), this.#store.friends(userId), this.#store.friendRequests(userId), this.#store.accessOf(userId),
    ])
    const hosts = await Promise.all(rows.map(async (row): Promise<HostView> => {
      const live = this.#hosts.get(row.id)
      return {
        id: row.id, name: row.name, settings: row.settings, online: !!live, platform: live?.platform, share: live?.share ?? 'off',
        codecs: live?.codecs ?? [], seats: live?.seats ?? [], padProblem: live?.padProblem, error: live?.error, video: live?.video, invites: await this.#store.invitesOf(row.id),
        peers: [...(live?.peers.values() ?? [])].map((p) => ({
          id: p.id, name: p.client.who.name, status: p.status, perms: p.perms, slots: p.slots, userId: p.client.who.userId,
        })),
      }
    }))
    return {
      me: { id: me.id, username: me.username, name: me.display_name },
      hosts,
      friends: friends.map((f): FriendView => {
        const sharing = [...this.#hosts.values()].filter((h) => h.row.userId === f.id && h.share === 'on')
        return {
          ...f, access: access.get(f.id) ?? DEFAULT_ACCESS, online: this.#clients.has(`user:${f.id}`) || [...this.#hosts.values()].some((h) => h.row.userId === f.id),
          hosts: sharing.map((h) => ({ id: h.row.id, name: h.row.name, platform: h.platform, busy: [...h.peers.values()].some((p) => p.status === 'connected') })),
        }
      }),
      requests: requests.map((r) => ({ id: r.id, username: r.username, name: r.name, incoming: r.incoming })),
    }
  }
}
