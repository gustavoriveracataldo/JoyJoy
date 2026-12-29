// Consultas a la base de datos.
import type { Db } from './db.ts'
import { checkPassword, hashPassword, hashToken, newId, newToken } from './security.ts'
import { type Access, cleanPerms, cleanSettings, type HostSettings } from './types.ts'

export interface User { id: string; username: string; name: string }
export interface HostRow { id: string; userId: string; name: string; settings: HostSettings; owner?: string }

const SESSION_MS = 30 * 86400_000
const INVITE_HOURS = 24

const toUser = (r: { id: string; username: string; display_name: string }): User => ({ id: r.id, username: r.username, name: r.display_name })
const toHost = (r: { id: string; user_id: string; name: string; settings: string }): HostRow => ({
  id: r.id, userId: r.user_id, name: r.name, settings: cleanSettings(JSON.parse(r.settings)),
})

export class Store {
  readonly db: Db
  #dummy?: Promise<string>
  constructor(db: Db) {
    this.db = db
  }

  async createUser(username: string, name: string, password: string): Promise<User | null> {
    const rows = this.db.query<{ id: string; username: string; display_name: string }>(
      `insert into users (id, username, display_name, pass_hash) values ($1, $2, $3, $4)
       on conflict (username) do nothing returning id, username, display_name`,
      [newId(), username, name, await hashPassword(password)],
    )
    return rows[0] ? toUser(rows[0]) : null
  }

  async login(username: string, password: string): Promise<User | null> {
    const [row] = this.db.query<{ id: string; username: string; display_name: string; pass_hash: string }>(
      'select * from users where username = $1', [username],
    )
    // Se calcula el hash aunque el usuario no exista, para no revelar cuáles existen.
    const ok = await checkPassword(password, row?.pass_hash ?? (await (this.#dummy ??= hashPassword('dummy'))))
    return row && ok ? toUser(row) : null
  }

  async createSession(userId: string): Promise<string> {
    const token = newToken()
    this.db.query('delete from sessions where expires_at < $1', [Date.now()])
    this.db.query('insert into sessions values ($1, $2, $3)', [hashToken(token), userId, Date.now() + SESSION_MS])
    return token
  }
  /** Alarga la sesión de quien la sigue usando, como mucho una vez al día. Dice si lo hizo. */
  async renewSession(token: string): Promise<boolean> {
    const until = Date.now() + SESSION_MS
    return this.db.query('update sessions set expires_at = $2 where token_hash = $1 and expires_at < $3 returning 1', [hashToken(token), until, until - 86400_000]).length > 0
  }
  async userBySession(token: string): Promise<User | null> {
    const [row] = this.db.query<{ id: string; username: string; display_name: string }>(
      'select u.* from sessions s join users u on u.id = s.user_id where s.token_hash = $1 and s.expires_at > $2',
      [hashToken(token), Date.now()],
    )
    return row ? toUser(row) : null
  }
  async deleteSession(token: string) {
    this.db.query('delete from sessions where token_hash = $1', [hashToken(token)])
  }

  // --- Amigos ---
  async friends(userId: string): Promise<User[]> {
    const rows = this.db.query<{ id: string; username: string; display_name: string }>(
      `select u.* from friendships f
       join users u on u.id = case when f.requester_id = $1 then f.addressee_id else f.requester_id end
       where f.accepted and (f.requester_id = $1 or f.addressee_id = $1) order by u.display_name`, [userId],
    )
    return rows.map(toUser)
  }
  async friendRequests(userId: string): Promise<(User & { incoming: boolean })[]> {
    const rows = this.db.query<{ id: string; username: string; display_name: string; incoming: number }>(
      `select u.*, (f.addressee_id = $1) as incoming from friendships f
       join users u on u.id = case when f.requester_id = $1 then f.addressee_id else f.requester_id end
       where not f.accepted and (f.requester_id = $1 or f.addressee_id = $1) order by f.created_at`, [userId],
    )
    return rows.map((r) => ({ ...toUser(r), incoming: !!r.incoming }))
  }
  async areFriends(a: string, b: string): Promise<boolean> {
    const rows = this.db.query(
      `select 1 from friendships where accepted and ((requester_id = $1 and addressee_id = $2) or (requester_id = $2 and addressee_id = $1))`, [a, b],
    )
    return rows.length > 0
  }
  /** Envía una solicitud. Si la otra persona ya había enviado una, quedan como amigos. */
  async requestFriend(from: string, username: string): Promise<{ otherId?: string; error?: string }> {
    const [other] = this.db.query<{ id: string }>('select id from users where username = $1', [username])
    if (!other) return { error: 'No existe nadie con ese nombre de usuario.' }
    if (other.id === from) return { error: 'No puedes agregarte a ti mismo.' }
    const reverse = this.db.query(
      'update friendships set accepted = 1 where requester_id = $1 and addressee_id = $2 returning 1', [other.id, from],
    )
    if (!reverse.length) {
      this.db.query('insert into friendships (requester_id, addressee_id, created_at) values ($1, $2, $3) on conflict do nothing', [from, other.id, Date.now()])
    }
    return { otherId: other.id }
  }
  async acceptFriend(userId: string, requesterId: string): Promise<boolean> {
    const rows = this.db.query(
      'update friendships set accepted = 1 where requester_id = $1 and addressee_id = $2 returning 1', [requesterId, userId],
    )
    return rows.length > 0
  }
  async removeFriend(a: string, b: string) {
    this.db.query('delete from friendships where (requester_id = $1 and addressee_id = $2) or (requester_id = $2 and addressee_id = $1)', [a, b])
    this.db.query('delete from friend_access where (owner_id = $1 and friend_id = $2) or (owner_id = $2 and friend_id = $1)', [a, b])
  }

  // --- PCs host ---
  async createHost(userId: string, name: string): Promise<{ id: string; token: string }> {
    const id = newId()
    const token = newToken()
    this.db.query('insert into hosts (id, user_id, name, token_hash, created_at) values ($1, $2, $3, $4, $5)', [id, userId, name, hashToken(token), Date.now()])
    return { id, token }
  }
  /** El PC que se conecta, con el nombre de su dueño. */
  async hostByToken(token: string): Promise<HostRow | null> {
    const [row] = this.db.query<Parameters<typeof toHost>[0] & { owner: string }>(
      'select h.*, u.display_name as owner from hosts h join users u on u.id = h.user_id where h.token_hash = $1', [hashToken(token)],
    )
    return row ? { ...toHost(row), owner: row.owner } : null
  }
  async host(id: string): Promise<HostRow | null> {
    const [row] = this.db.query<never>('select * from hosts where id = $1', [id])
    return row ? toHost(row) : null
  }
  async hostsOf(userId: string): Promise<HostRow[]> {
    return this.db.query<never>('select * from hosts where user_id = $1 order by created_at', [userId]).map(toHost)
  }
  async updateHost(id: string, name: string, settings: HostSettings) {
    this.db.query('update hosts set name = $2, settings = $3 where id = $1', [id, name, JSON.stringify(settings)])
  }
  async deleteHost(id: string) {
    this.db.query('delete from hosts where id = $1', [id])
  }

  // --- Invitaciones y acceso de cada amigo ---
  async createInvite(hostId: string): Promise<string> {
    const code = newId()
    this.db.query('delete from invites where expires_at < $1', [Date.now()])
    this.db.query('insert into invites values ($1, $2, $3)', [code, hostId, Date.now() + INVITE_HOURS * 3600_000])
    return code
  }
  async invitesOf(hostId: string): Promise<{ code: string; expiresAt: string }[]> {
    const rows = this.db.query<{ code: string; expires_at: number }>(
      'select code, expires_at from invites where host_id = $1 and expires_at > $2 order by expires_at', [hostId, Date.now()],
    )
    return rows.map((r) => ({ code: r.code, expiresAt: new Date(r.expires_at).toISOString() }))
  }
  async inviteHost(code: string): Promise<HostRow | null> {
    const [row] = this.db.query<never>(
      'select h.* from invites i join hosts h on h.id = i.host_id where i.code = $1 and i.expires_at > $2', [code, Date.now()],
    )
    return row ? toHost(row) : null
  }
  async deleteInvite(code: string, ownerId: string): Promise<string | null> {
    const [row] = this.db.query<{ host_id: string }>(
      'delete from invites where code = $1 and host_id in (select id from hosts where user_id = $2) returning host_id', [code, ownerId],
    )
    return row?.host_id ?? null
  }
  async setAccess(ownerId: string, friendId: string, access: Access) {
    this.db.query(
      `insert into friend_access (owner_id, friend_id, perms, auto) values ($1, $2, $3, $4)
       on conflict (owner_id, friend_id) do update set perms = excluded.perms, auto = excluded.auto`,
      [ownerId, friendId, JSON.stringify(access.perms), access.auto],
    )
  }
  /** Vuelve a exigir aprobación, sin olvidar los permisos elegidos. */
  async requireApproval(ownerId: string, friendId: string) {
    this.db.query('update friend_access set auto = 0 where owner_id = $1 and friend_id = $2', [ownerId, friendId])
  }
  async accessOf(ownerId: string): Promise<Map<string, Access>> {
    const rows = this.db.query<{ friend_id: string; perms: string; auto: number }>('select * from friend_access where owner_id = $1', [ownerId])
    return new Map(rows.map((r) => [r.friend_id, { perms: cleanPerms(JSON.parse(r.perms)), auto: !!r.auto }]))
  }
}
