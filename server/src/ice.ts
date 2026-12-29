// Cómo se encuentran dos PC: STUN les dice su dirección pública y TURN retransmite cuando no logran verse directo.
import { createHmac } from 'node:crypto'
import type { Config } from './config.ts'
import type { IceServer } from './types.ts'

export type Ice = (who: string) => Promise<IceServer[]>

/** Credenciales temporales de un repetidor propio (mecanismo `use-auth-secret` de coturn). */
export function coturn(urls: string[], secret: string, who: string, now = Date.now()): IceServer {
  const username = `${Math.floor(now / 1000) + 12 * 3600}:${who}`
  return { urls, username, credential: createHmac('sha1', secret).update(username).digest('base64') }
}

const TTL_S = 24 * 3600
const REUSE_MS = 3600_000

export function createIce(config: Config): Ice {
  const stun: IceServer[] = config.stunUrls.length ? [{ urls: config.stunUrls }] : []
  const { turnKey, turnUrls, turnSecret } = config
  if (!turnKey) return async (who) => (turnUrls.length && turnSecret ? [...stun, coturn(turnUrls, turnSecret, who)] : stun)

  let last: { servers: Promise<IceServer[]>; at: number } | undefined
  const ask = async (): Promise<IceServer[]> => {
    const res = await fetch(`${turnKey.api}/v1/turn/keys/${turnKey.id}/credentials/generate-ice-servers`, {
      method: 'POST', headers: { authorization: `Bearer ${turnKey.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: TTL_S }), signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { iceServers } = (await res.json()) as { iceServers: IceServer[] }
    return iceServers
  }
  return async () => {
    if (!last || Date.now() - last.at > REUSE_MS) last = { servers: ask(), at: Date.now() }
    try {
      return await last.servers
    } catch (e) {
      // Sin repetidor la mayoría igual se conecta directo.
      console.error('repetidor de Cloudflare:', e)
      last = undefined
      return stun
    }
  }
}
