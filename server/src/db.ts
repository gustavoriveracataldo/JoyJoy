// Base de datos: SQLite. En un PC es un archivo (node.ts); en Cloudflare, la del propio servidor (worker.ts).

/** Lo único que cambia entre ambos. */
export interface Sql {
  /** Varias sentencias, sin parámetros. */
  exec(script: string): void
  /** Una sentencia con parámetros `?`. */
  all(sql: string, params: SqlValue[]): unknown[]
}
export type SqlValue = string | number | null

export interface Db {
  /** Los parámetros se escriben `$1`, `$2`… y se pueden repetir. */
  query<T = Record<string, unknown>>(sql: string, params?: (SqlValue | boolean)[]): T[]
}

// Las fechas son milisegundos y los sí/no, 1 o 0.
const SCHEMA = `
create table if not exists users (
  id text primary key,
  username text not null unique,
  display_name text not null,
  pass_hash text not null
);
create table if not exists sessions (
  token_hash text primary key,
  user_id text not null references users(id) on delete cascade,
  expires_at integer not null
);
create table if not exists friendships (
  requester_id text not null references users(id) on delete cascade,
  addressee_id text not null references users(id) on delete cascade,
  accepted integer not null default 0,
  created_at integer not null,
  primary key (requester_id, addressee_id)
);
create table if not exists hosts (
  id text primary key,
  user_id text not null references users(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  settings text not null default '{}',
  created_at integer not null
);
create table if not exists invites (
  code text primary key,
  host_id text not null references hosts(id) on delete cascade,
  expires_at integer not null
);
-- Lo que cada persona le permite a cada amigo en todos sus PC.
create table if not exists friend_access (
  owner_id text not null references users(id) on delete cascade,
  friend_id text not null references users(id) on delete cascade,
  perms text not null,
  auto integer not null default 0,
  primary key (owner_id, friend_id)
);
`

export function openDb(sql: Sql): Db {
  sql.exec(SCHEMA)
  return {
    query(text, params = []) {
      const values: SqlValue[] = []
      const flat = text.replace(/\$(\d+)/g, (_, n: string) => {
        const v = params[Number(n) - 1]!
        values.push(typeof v === 'boolean' ? Number(v) : v)
        return '?'
      })
      return sql.all(flat, values) as never
    },
  }
}
