import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { IceServer } from './types.ts'

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>

export const newId = () => randomBytes(9).toString('base64url')
export const newToken = () => randomBytes(32).toString('base64url')
/** Los tokens se guardan solo como hash: una filtración de la base no permite iniciar sesión. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`
}

export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', hash = ''] = stored.split(':')
  const expected = Buffer.from(hash, 'hex')
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 32)
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

/** Código corto de vinculación, sin caracteres que se confundan (0/O, 1/I/L). */
export function pairingCode(): string {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const chars: string[] = []
  while (chars.length < 8) {
    const b = randomBytes(1)[0]!
    if (b < 256 - (256 % abc.length)) chars.push(abc[b % abc.length]!)
  }
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}

/** Credenciales TURN temporales (mecanismo `use-auth-secret` de coturn). */
export function iceServers(
  env: { stunUrls: string[]; turnUrls: string[]; turnSecret?: string },
  who: string,
  now = Date.now(),
): IceServer[] {
  const list: IceServer[] = env.stunUrls.length ? [{ urls: env.stunUrls }] : []
  if (env.turnUrls.length && env.turnSecret) {
    const username = `${Math.floor(now / 1000) + 12 * 3600}:${who}`
    const credential = createHmac('sha1', env.turnSecret).update(username).digest('base64')
    list.push({ urls: env.turnUrls, username, credential })
  }
  return list
}

/** Límite de intentos por ventana fija, en memoria. */
export class RateLimiter {
  #hits = new Map<string, { n: number; reset: number }>()
  readonly max: number
  readonly windowMs: number
  constructor(max: number, windowMs: number) {
    this.max = max
    this.windowMs = windowMs
  }
  allow(key: string, now = Date.now()): boolean {
    if (this.#hits.size > 10_000) for (const [k, v] of this.#hits) if (v.reset <= now) this.#hits.delete(k)
    const hit = this.#hits.get(key)
    if (!hit || hit.reset <= now) {
      this.#hits.set(key, { n: 1, reset: now + this.windowMs })
      return true
    }
    return ++hit.n <= this.max
  }
}
