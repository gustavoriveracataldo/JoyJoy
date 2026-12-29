// Base de datos: PostgreSQL si hay DATABASE_URL; si no, PGlite (Postgres embebido en una carpeta).
// Ambos hablan el mismo SQL, así que el resto del servidor no nota la diferencia.
import { mkdirSync } from 'node:fs'

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  close(): Promise<void>
}

const SCHEMA = `
create table if not exists users (
  id text primary key,
  username text not null unique,
  display_name text not null,
  pass_hash text not null,
  created_at timestamptz not null default now()
);
create table if not exists sessions (
  token_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  expires_at timestamptz not null
);
create table if not exists friendships (
  requester_id text not null references users(id) on delete cascade,
  addressee_id text not null references users(id) on delete cascade,
  accepted boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (requester_id, addressee_id)
);
create table if not exists hosts (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  settings jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create table if not exists invites (
  code text primary key,
  host_id text not null references hosts(id) on delete cascade,
  expires_at timestamptz not null
);
-- Lo que cada persona le permite a cada amigo en todos sus PC.
create table if not exists friend_access (
  owner_id text not null references users(id) on delete cascade,
  friend_id text not null references users(id) on delete cascade,
  perms jsonb not null,
  auto boolean not null default false,
  primary key (owner_id, friend_id)
);
-- Antes se guardaba por PC, y solo para quien entraba sin preguntar.
do $$ begin
  if to_regclass('trusted') is not null then
    insert into friend_access (owner_id, friend_id, perms, auto)
      select distinct on (h.user_id, t.user_id) h.user_id, t.user_id, t.perms, true from trusted t join hosts h on h.id = t.host_id
      on conflict do nothing;
    drop table trusted;
  end if;
end $$;
`

export async function openDb(opts: { url?: string; dir?: string } = {}): Promise<Db> {
  if (opts.url) {
    const { default: pg } = await import('pg')
    const pool = new pg.Pool({ connectionString: opts.url, max: 10 })
    await pool.query(SCHEMA)
    return {
      query: async (sql, params = []) => (await pool.query(sql, params)).rows as never,
      close: () => pool.end(),
    }
  }
  const { PGlite } = await import('@electric-sql/pglite')
  if (opts.dir) mkdirSync(opts.dir, { recursive: true })
  const lite = opts.dir ? new PGlite(opts.dir) : new PGlite()
  await lite.exec(SCHEMA)
  return {
    query: async (sql, params = []) => (await lite.query(sql, params)).rows as never,
    close: () => lite.close(),
  }
}
